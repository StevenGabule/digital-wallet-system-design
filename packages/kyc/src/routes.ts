/**
 * Split 03 §5 — the HTTP surface, mounted in the combined API service (plan D4). None of
 * these routes move money, so none takes an Idempotency-Key; each is made safe to retry by
 * its own state check.
 */
import type { FastifyPluginAsync } from 'fastify';
import { requireAuth, requireScopes } from '@app/auth';
import { ConflictError, newId, ValidationError } from '@app/core';
import { query, withTransaction } from '@app/db';
import { PgErrorCode } from '@app/db';
import type { KycDeps } from './application.ts';
import { submitApplication } from './application.ts';
import { submitCip } from './cip.ts';
import { completeDocumentUpload, requestDocumentUpload } from './documents.ts';
import { getKycStatus } from './gate.ts';
import { openProfile, reinstateSubject, reopenSubject, suspendSubject } from './lifecycle.ts';
import { decideReview, listOpenReviews } from './reviews.ts';
import type { CipPerson, KycDocType } from './types.ts';
import type { ReviewKind } from './evidence.ts';

const HANDLE_RE = /^[a-z0-9_]{3,30}$/;
const PHONE_RE = /^\+[1-9][0-9]{1,14}$/;
const EMAIL_RE = /^[^@\s]+@[^@\s]+[.][^@\s]+$/;

export function kycRoutes(deps: KycDeps): FastifyPluginAsync {
  return async (fastify) => {
    // ── Registration (T1) ─────────────────────────────────────────────────────────────────
    fastify.post('/v1/users', async (request, reply) => {
      const body = request.body as { handle?: string; phone?: string; email?: string };
      const handle = (body.handle ?? '').replace(/^@/, '').toLowerCase();
      if (!HANDLE_RE.test(handle)) throw new ValidationError('handle must match [a-z0-9_]{3,30}');
      if (!PHONE_RE.test(body.phone ?? '')) throw new ValidationError('phone must be E.164');
      if (!EMAIL_RE.test(body.email ?? '')) throw new ValidationError('email is not plausible');

      const userId = newId('usr');
      try {
        await withTransaction(async (tx) => {
          await tx.query(
            `INSERT INTO users (id, handle, phone_e164, email) VALUES ($1, $2, $3, $4)`,
            [userId, handle, body.phone, body.email],
          );
          await openProfile(tx, { subjectId: userId, subjectType: 'user' });
        });
      } catch (e) {
        // withTransaction surfaces the pg error as TxRolledBack's `cause`.
        const cause = ((e as { cause?: unknown }).cause ?? e) as {
          code?: string;
          constraint?: string;
        };
        if (cause.code === (PgErrorCode.UniqueViolation as string)) {
          if (cause.constraint === 'users_handle_key') {
            throw new ConflictError('handle_taken', 'that handle is taken');
          }
          if (cause.constraint === 'users_phone_e164_key') {
            throw new ConflictError('phone_taken', 'that phone number is already registered');
          }
          if (cause.constraint === 'users_email_key') {
            throw new ConflictError('email_taken', 'that email is already registered');
          }
        }
        throw e;
      }
      return reply.status(201).send({ userId, handle, kycStatus: 'unverified' });
    });

    // ── Subject-scoped ────────────────────────────────────────────────────────────────────
    fastify.post('/v1/kyc/cip', async (request, reply) => {
      const principal = requireAuth(request);
      await submitCip(principal.userId, request.body as CipPerson);
      const view = await getKycStatus(principal.userId);
      return reply.status(202).send({ status: view.status, requirements: view.requirements });
    });

    fastify.post('/v1/kyc/documents', async (request, reply) => {
      const principal = requireAuth(request);
      const body = request.body as { docType?: string; contentType?: string };
      const out = await requestDocumentUpload(
        principal.userId,
        (body.docType ?? '') as KycDocType,
        body.contentType ?? '',
        deps,
      );
      return reply.status(201).send(out);
    });

    fastify.post('/v1/kyc/documents/:documentId/complete', async (request) => {
      const principal = requireAuth(request);
      const { documentId } = request.params as { documentId: string };
      return completeDocumentUpload(principal.userId, documentId, deps);
    });

    fastify.post('/v1/kyc/submit', async (request, reply) => {
      const principal = requireAuth(request);
      const view = await submitApplication(principal.userId, deps);
      return reply.status(202).send(view);
    });

    fastify.get('/v1/kyc/status', async (request) => {
      const principal = requireAuth(request);
      return getKycStatus(principal.userId);
    });

    // ── Agent surfaces ────────────────────────────────────────────────────────────────────
    fastify.get(
      '/v1/kyc/subjects/:subjectId',
      { preHandler: [requireScopes('kyc:read')] },
      async (request) => {
        const { subjectId } = request.params as { subjectId: string };
        const view = await getKycStatus(subjectId); // throws 404 subject_not_found
        const { rows: profile } = await query<{ status_reason: string | null }>(
          `SELECT status_reason FROM kyc_profiles WHERE subject_id = $1`,
          [subjectId],
        );
        const { rows: history } = await query(
          `SELECT from_status, to_status, event, actor_type, reason_code, created_at
             FROM kyc_status_history WHERE subject_id = $1 ORDER BY id`,
          [subjectId],
        );
        return { ...view, statusReason: profile[0]?.status_reason ?? null, history };
      },
    );

    fastify.get(
      '/v1/kyc/reviews',
      { preHandler: [requireScopes('kyc:review')] },
      async (request) => {
        const q = request.query as { kind?: string; limit?: string };
        const limit = Math.min(Number(q.limit ?? 50) || 50, 200);
        const reviews = await listOpenReviews(q.kind as ReviewKind | undefined, limit);
        return { reviews, nextCursor: null };
      },
    );

    fastify.post(
      '/v1/kyc/reviews/:reviewId/decision',
      { preHandler: [requireScopes('kyc:review')] },
      async (request) => {
        const principal = requireAuth(request);
        const { reviewId } = request.params as { reviewId: string };
        const body = request.body as { vote?: 'approve' | 'reject'; note?: string };
        if (body.vote !== 'approve' && body.vote !== 'reject') {
          throw new ValidationError('vote must be approve or reject');
        }
        return decideReview(reviewId, principal, body.vote, body.note);
      },
    );

    fastify.post(
      '/v1/kyc/subjects/:subjectId/suspend',
      { preHandler: [requireScopes('kyc:admin')] },
      async (request) => {
        const principal = requireAuth(request);
        const { subjectId } = request.params as { subjectId: string };
        const body = request.body as { reasonCode?: string };
        if (body.reasonCode === undefined || body.reasonCode === '') {
          throw new ValidationError('reasonCode is required');
        }
        await suspendSubject(subjectId, body.reasonCode, principal);
        return { status: 'suspended' };
      },
    );

    fastify.post(
      '/v1/kyc/subjects/:subjectId/reinstate',
      { preHandler: [requireScopes('kyc:admin')] },
      async (request) => {
        const principal = requireAuth(request);
        const { subjectId } = request.params as { subjectId: string };
        const status = await reinstateSubject(subjectId, principal);
        return { status };
      },
    );

    fastify.post(
      '/v1/kyc/subjects/:subjectId/reopen',
      { preHandler: [requireScopes('kyc:admin')] },
      async (request) => {
        const principal = requireAuth(request);
        const { subjectId } = request.params as { subjectId: string };
        return reopenSubject(subjectId, principal);
      },
    );
  };
}
