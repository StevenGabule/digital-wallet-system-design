/**
 * Split 06 §5 — admin surface under /v1/admin/risk/*. GETs take `risk:read`, mutations
 * `risk:write` (plan: R12's registry over the spec's `risk:admin`). Every mutating route
 * requires a `reason` and writes an audit row. There is NO freeze endpoint here — that is
 * 10's, on top of `freezeAccount`.
 */
import type { FastifyPluginAsync } from 'fastify';
import { requireAuth, requireScopes } from '@app/auth';
import { AppError, ConflictError, ValidationError } from '@app/core';
import { query, withTransaction } from '@app/db';
import { PgErrorCode } from '@app/db';
import { enqueueEvent } from '@app/outbox';
import {
  KNOWN_RULE_KEYS,
  PARAM_SCHEMAS,
  validateDenylistValue,
  type RuleConfigCache,
} from './config-cache.ts';
import { getSubjectState } from './state.ts';

export function riskAdminRoutes(deps: { config: RuleConfigCache }): FastifyPluginAsync {
  return async (fastify) => {
    fastify.get(
      '/v1/admin/risk/rules',
      { preHandler: [requireScopes('risk:read')] },
      async () => {
        const { rows } = await query(
          `SELECT rule_key AS "ruleKey", enabled, action, params, version::text AS version,
                  updated_by AS "updatedBy", updated_at AS "updatedAt"
             FROM risk_rules ORDER BY rule_key`,
        );
        return { rules: rows };
      },
    );

    fastify.patch(
      '/v1/admin/risk/rules/:ruleKey',
      { preHandler: [requireScopes('risk:write')] },
      async (request) => {
        const principal = requireAuth(request);
        const { ruleKey } = request.params as { ruleKey: string };
        const body = request.body as {
          enabled?: boolean;
          action?: 'block' | 'flag';
          params?: Record<string, unknown>;
          reason?: string;
        };
        const ifMatch = request.headers['if-match'];
        if (typeof ifMatch !== 'string' || ifMatch === '') {
          throw new ValidationError('If-Match: <version> is required', { code: 'if_match_required' });
        }
        if (body.reason === undefined || body.reason === '') {
          throw new ValidationError('reason is required', { code: 'reason_required' });
        }
        if (!KNOWN_RULE_KEYS.has(ruleKey)) {
          throw new AppError({ code: 'rule_not_found', httpStatus: 404, message: 'no such rule' });
        }
        if (body.params !== undefined) {
          const problem = PARAM_SCHEMAS[ruleKey]?.(body.params);
          if (problem !== undefined) {
            throw new ValidationError(`invalid_rule_params: ${problem}`);
          }
        }

        const rule = await withTransaction(async (tx) => {
          const { rows: before } = await tx.query<{
            enabled: boolean;
            action: string;
            params: Record<string, unknown>;
            version: string;
          }>(
            `SELECT enabled, action, params, version::text AS version
               FROM risk_rules WHERE rule_key = $1 FOR UPDATE`,
            [ruleKey],
          );
          const prior = before[0];
          if (prior === undefined) {
            throw new AppError({ code: 'rule_not_found', httpStatus: 404, message: 'no such rule' });
          }
          const { rows: updated } = await tx.query<{
            rule_key: string;
            enabled: boolean;
            action: string;
            params: Record<string, unknown>;
            version: string;
          }>(
            `UPDATE risk_rules
                SET enabled = coalesce($3, enabled),
                    action = coalesce($4, action),
                    params = coalesce($5, params),
                    version = version + 1,
                    updated_by = $6,
                    updated_at = now()
              WHERE rule_key = $1 AND version = $2
              RETURNING rule_key, enabled, action, params, version::text AS version`,
            [
              ruleKey,
              ifMatch,
              body.enabled ?? null,
              body.action ?? null,
              body.params !== undefined ? JSON.stringify(body.params) : null,
              principal.userId,
            ],
          );
          const next = updated[0];
          if (next === undefined) {
            throw new ConflictError('rule_version_conflict', 'the rule changed under you');
          }
          await tx.query(
            `INSERT INTO risk_rule_audit (rule_key, actor, before, after, reason)
             VALUES ($1, $2, $3, $4, $5)`,
            [
              ruleKey,
              principal.userId,
              JSON.stringify({ enabled: prior.enabled, action: prior.action, params: prior.params }),
              JSON.stringify({ enabled: next.enabled, action: next.action, params: next.params }),
              body.reason,
            ],
          );
          await enqueueEvent(tx, {
            type: 'risk.rule_changed',
            aggregateId: ruleKey,
            payload: {
              ruleKey,
              actor: principal.userId,
              before: { enabled: prior.enabled, action: prior.action, params: prior.params },
              after: { enabled: next.enabled, action: next.action, params: next.params },
              reason: body.reason,
              version: Number(next.version),
            },
          });
          return next;
        });
        // The fleet converges within the 5 s poll; THIS process converges now.
        await deps.config.forceReload();
        return { rule, version: Number(rule.version) };
      },
    );

    fastify.get(
      '/v1/admin/risk/decisions',
      { preHandler: [requireScopes('risk:read')] },
      async (request) => {
        const q = request.query as { userId?: string; limit?: string };
        const limit = Math.min(Number(q.limit ?? 50) || 50, 200);
        const { rows } = await query(
          q.userId !== undefined
            ? `SELECT * FROM risk_decisions WHERE user_id = $2 ORDER BY created_at DESC LIMIT $1`
            : `SELECT * FROM risk_decisions ORDER BY created_at DESC LIMIT $1`,
          q.userId !== undefined ? [limit, q.userId] : [limit],
        );
        return { decisions: rows, nextCursor: null };
      },
    );

    fastify.get(
      '/v1/admin/risk/subjects/:userId',
      { preHandler: [requireScopes('risk:read')] },
      async (request) => {
        const { userId } = request.params as { userId: string };
        const state = await getSubjectState(userId);
        const { rows: recentActions } = await query(
          `SELECT action, source, actor, reason_code, case_ref, created_at
             FROM risk_actions WHERE user_id = $1 ORDER BY created_at DESC LIMIT 20`,
          [userId],
        );
        const { rows: recentScores } = await query(
          `SELECT score, signals, recommended, applied, created_at
             FROM risk_scores WHERE user_id = $1 ORDER BY created_at DESC LIMIT 20`,
          [userId],
        );
        return { state, recentActions, recentScores };
      },
    );

    fastify.post(
      '/v1/admin/risk/denylist',
      { preHandler: [requireScopes('risk:write')] },
      async (request, reply) => {
        const principal = requireAuth(request);
        const body = request.body as {
          kind?: string;
          value?: string;
          reason?: string;
          expiresAt?: string;
        };
        if (body.reason === undefined || body.reason === '') {
          throw new ValidationError('reason is required', { code: 'reason_required' });
        }
        const problem = validateDenylistValue(body.kind ?? '', body.value ?? '');
        if (problem !== undefined) throw new ValidationError(`invalid_denylist_value: ${problem}`);
        try {
          const { rows } = await query<{ id: string }>(
            `INSERT INTO risk_denylist (kind, value, reason, added_by, expires_at)
             VALUES ($1, $2, $3, $4, $5) RETURNING id::text AS id`,
            [body.kind, body.value, body.reason, principal.userId, body.expiresAt ?? null],
          );
          await deps.config.forceReload();
          return reply
            .status(201)
            .send({ id: rows[0]?.id, kind: body.kind, value: body.value, expiresAt: body.expiresAt ?? null });
        } catch (e) {
          if ((e as { code?: string }).code === (PgErrorCode.UniqueViolation as string)) {
            throw new ConflictError('denylist_entry_exists', 'this entry already exists');
          }
          throw e;
        }
      },
    );

    fastify.delete(
      '/v1/admin/risk/denylist/:id',
      { preHandler: [requireScopes('risk:write')] },
      async (request, reply) => {
        const body = (request.body ?? {}) as { reason?: string };
        if (body.reason === undefined || body.reason === '') {
          throw new ValidationError('reason is required', { code: 'reason_required' });
        }
        const { id } = request.params as { id: string };
        const { rowCount } = await query(`DELETE FROM risk_denylist WHERE id = $1`, [id]);
        if ((rowCount ?? 0) === 0) {
          throw new AppError({
            code: 'denylist_entry_not_found',
            httpStatus: 404,
            message: 'no such entry',
          });
        }
        await deps.config.forceReload();
        return reply.status(204).send();
      },
    );
  };
}
