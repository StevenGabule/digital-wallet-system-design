import type { FastifyPluginAsync } from 'fastify';
import { AppError, type Money } from '@app/core';
import { requireAuth, requireScopes, type Scope } from '@app/auth';
import { query } from '@app/db';
import { idempotent } from '@app/idempotency';
import { panGuard } from '@app/rails';
import { approveResolution, assignBreak, getBreak, listBreaks, resolveBreak } from './breaks.ts';
import { runDriftCheck } from './drift.ts';
import { ingestSettlementFile } from './ingest.ts';
import { runNightlyIngest } from './nightly.ts';
import type { BreakClassification, BreakState, Rail, ResolutionAction } from './types.ts';

/** §6.10 posture, 11's scopes: finance-ops principals are agents (agt_*) holding
 * recon:read / recon:write. Scope alone is not enough (plan D6). */
function requireFinanceOps(scope: Scope) {
  const scopeCheck = requireScopes(scope);
  return [
    scopeCheck,
    async (request: Parameters<typeof requireAuth>[0]): Promise<void> => {
      const p = requireAuth(request);
      if (!p.userId.startsWith('agt_')) {
        throw new AppError({ code: 'forbidden_scope', httpStatus: 403, message: 'not a finance-ops principal' });
      }
    },
  ];
}

const csv = (v: unknown): string[] | undefined =>
  typeof v === 'string' && v !== '' ? v.split(',') : undefined;

/** §5 — the finance-ops surface, mounted at /v1/ops/reconciliation. */
export function reconRoutes(): FastifyPluginAsync {
  return async (fastify) => {
    fastify.get('/v1/ops/reconciliation/breaks', { preHandler: requireFinanceOps('recon:read') }, async (request) => {
      const q = request.query as Record<string, string | undefined>;
      return listBreaks({
        state: csv(q.state) as BreakState[] | undefined,
        classification: csv(q.classification) as BreakClassification[] | undefined,
        rail: q.rail,
        assigneeId: q.assigneeId,
        minAgeDays: q.minAgeDays !== undefined ? Number(q.minAgeDays) : undefined,
        limit: q.limit !== undefined ? Number(q.limit) : undefined,
        cursor: q.cursor,
      });
    });

    fastify.get('/v1/ops/reconciliation/breaks/:id', { preHandler: requireFinanceOps('recon:read') }, async (request, reply) => {
      const detail = await getBreak((request.params as { id: string }).id);
      if (detail === undefined) {
        return reply.code(404).send({ error: { code: 'break_not_found', message: 'no such break' } });
      }
      return detail;
    });

    fastify.post('/v1/ops/reconciliation/breaks/:id/assign', { preHandler: requireFinanceOps('recon:write') }, async (request) => {
      const body = request.body as { assigneeId: string; expectedVersion: number };
      return assignBreak({
        breakId: (request.params as { id: string }).id,
        assigneeId: body.assigneeId,
        actorId: requireAuth(request).userId,
        expectedVersion: body.expectedVersion,
      });
    });

    fastify.post('/v1/ops/reconciliation/breaks/:id/resolve', {
      preHandler: [...requireFinanceOps('recon:write'), panGuard(), idempotent()],
    }, async (request, reply) => {
      const body = request.body as {
        action: ResolutionAction; expectedVersion: number; note: string;
        targetAccountId?: string; targetRefId?: string; amountCents?: number;
      };
      const result = await resolveBreak({
        breakId: (request.params as { id: string }).id,
        action: body.action,
        actorId: requireAuth(request).userId,
        expectedVersion: body.expectedVersion,
        targetAccountId: body.targetAccountId,
        targetRefId: body.targetRefId,
        amountCents: body.amountCents as Money | undefined,
        note: body.note,
      });
      return reply.code(result.state === 'pending_approval' ? 202 : 200).send(result);
    });

    fastify.post('/v1/ops/reconciliation/breaks/:id/approve', { preHandler: requireFinanceOps('recon:write') }, async (request) => {
      const body = request.body as { expectedVersion: number; note?: string };
      return approveResolution({
        breakId: (request.params as { id: string }).id,
        approverId: requireAuth(request).userId,
        expectedVersion: body.expectedVersion,
        note: body.note ?? 'approved',
      });
    });

    fastify.get('/v1/ops/reconciliation/runs', { preHandler: requireFinanceOps('recon:read') }, async (request) => {
      const q = request.query as { fileId?: string; limit?: string };
      const { rows } = await query(
        `SELECT r.id, r.file_id, r.attempt_no, r.trigger, r.outcome, r.records_parsed,
                r.records_matched, r.breaks_opened, r.postings_made, r.started_at, r.finished_at,
                f.rail, f.business_date::text AS business_date, f.state AS file_state
           FROM recon_file_runs r JOIN recon_files f ON f.id = r.file_id
          WHERE ($1::text IS NULL OR r.file_id = $1)
          ORDER BY r.started_at DESC LIMIT $2`,
        [q.fileId ?? null, Math.min(Number(q.limit ?? 50), 200)],
      );
      return { runs: rows };
    });

    fastify.post('/v1/ops/reconciliation/runs', {
      preHandler: [...requireFinanceOps('recon:write'), idempotent()],
    }, async (request, reply) => {
      const body = request.body as { rail?: Rail; s3Bucket?: string; s3Key?: string; businessDate?: string };
      const actorId = requireAuth(request).userId;
      if (body.businessDate !== undefined) {
        return runNightlyIngest({ businessDate: body.businessDate, rails: body.rail !== undefined ? [body.rail] : undefined });
      }
      if (body.rail === undefined || body.s3Bucket === undefined || body.s3Key === undefined) {
        return reply.code(422).send({
          error: { code: 'validation_failed', message: 'rail + s3Bucket + s3Key, or businessDate' },
        });
      }
      return ingestSettlementFile({
        rail: body.rail, s3Bucket: body.s3Bucket, s3Key: body.s3Key, trigger: 'manual', actorId,
      });
    });

    fastify.get('/v1/ops/reconciliation/drift/latest', { preHandler: requireFinanceOps('recon:read') }, async () => {
      const { rows } = await query(
        `SELECT r.*, COALESCE(
                  (SELECT json_agg(f.*) FROM recon_drift_findings f WHERE f.run_id = r.id), '[]'::json
                ) AS findings
           FROM recon_drift_runs r ORDER BY r.started_at DESC LIMIT 1`,
      );
      return { run: rows[0] ?? null };
    });

    fastify.post('/v1/ops/reconciliation/drift', { preHandler: requireFinanceOps('recon:write') }, async (request) => {
      const body = (request.body ?? {}) as { mode?: 'incremental' | 'full'; settlingLagMs?: number };
      return runDriftCheck({ mode: body.mode ?? 'incremental', settlingLagMs: body.settlingLagMs });
    });
  };
}
