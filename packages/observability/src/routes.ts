/**
 * Split 13 §5 — the /ops surface, served on the wallet_ops role; the two audit reads on a
 * wallet_audit_reader connection. There is NO route that accepts an audit record and none
 * that deletes one — the only writer is a database trigger, asserted by enumeration in §9.
 */
import { requireAuth, requireScopes } from '@app/auth';
import { panGuard } from '@app/rails';
import { AppError } from '@app/core';
import type { FastifyPluginAsync } from 'fastify';
import { verifyLedgerAuditChain } from './audit-verify.ts';
import { noCoverageRun } from './coverage.ts';
import { modeState, setMode, type DegradationMode } from './mode.ts';
import { auditReaderQuery, opsQuery } from './ops-db.ts';
import { availability, validateWindow } from './sli.ts';

export const opsRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.get('/ops/mode', { preHandler: requireScopes('support:read') }, async () => {
    const s = await modeState();
    return {
      mode: s.mode,
      version: s.version,
      reason: s.reason,
      actorId: s.actorId,
      changedAt: s.changedAt.toISOString(),
    };
  });

  fastify.put('/ops/mode', { preHandler: [requireScopes('support:write'), panGuard()] }, async (request) => {
    const p = requireAuth(request);
    const body = request.body as { mode?: unknown; reason?: unknown; expectedVersion?: unknown };
    const s = await setMode(p, {
      mode: body.mode as DegradationMode,
      reason: String(body.reason ?? ''),
      expectedVersion: Number(body.expectedVersion ?? -1),
    });
    return {
      mode: s.mode,
      version: s.version,
      reason: s.reason,
      actorId: s.actorId,
      changedAt: s.changedAt.toISOString(),
    };
  });

  fastify.get(
    '/ops/mode/history',
    { preHandler: requireScopes('support:read') },
    async (request) => {
      const { limit } = request.query as { limit?: string };
      const n = Math.min(Number(limit ?? 50) || 50, 500);
      const { rows } = await opsQuery<{
        from_mode: string;
        to_mode: string;
        reason: string;
        actor_id: string;
        changed_at: Date;
      }>(
        `SELECT from_mode, to_mode, reason, actor_id, changed_at
           FROM ops_mode_transitions ORDER BY id DESC LIMIT $1`,
        [n],
      );
      return {
        transitions: rows.map((r) => ({
          fromMode: r.from_mode,
          toMode: r.to_mode,
          reason: r.reason,
          actorId: r.actor_id,
          changedAt: r.changed_at.toISOString(),
        })),
      };
    },
  );

  fastify.get(
    '/ops/availability',
    { preHandler: requireScopes('support:read') },
    async (request) => {
      const q = request.query as { sli?: string; from?: string; to?: string };
      const window = validateWindow(q.sli ?? '', q.from ?? '', q.to ?? '');
      const report = await availability(window.sli, window.from, window.to);
      return {
        sli: report.sli,
        from: report.from.toISOString(),
        to: report.to.toISOString(),
        good: report.good,
        total: report.total,
        ratio: report.ratio,
        target: report.target,
        errorBudgetRemainingRatio: report.errorBudgetRemainingRatio,
        minutesMissing: report.minutesMissing,
      };
    },
  );

  fastify.get(
    '/ops/traces/:correlationId',
    { preHandler: requireScopes('support:read') },
    async (request) => {
      const { correlationId } = request.params as { correlationId: string };
      const { rows } = await opsQuery<{
        trace_id: string;
        span_id: string;
        parent_span_id: string | null;
        service: string;
        name: string;
        started_at: Date;
        ended_at: Date;
        duration_ms: number;
        status: string;
        attributes: Record<string, unknown>;
        links: Array<{ traceId: string; reason: string }>;
      }>(
        `SELECT trace_id, span_id, parent_span_id, service, name, started_at, ended_at,
                duration_ms, status, attributes, links
           FROM ops_spans WHERE correlation_id = $1 ORDER BY started_at`,
        [correlationId],
      );
      if (rows.length === 0) {
        // §5.3: a correlation the AUDIT trail knows but the spans have outlived is 410.
        const audited = await auditReaderQuery<{ n: string }>(
          `SELECT count(*)::text AS n FROM audit.ledger_mutations WHERE correlation_id = $1`,
          [correlationId],
        );
        if (Number(audited.rows[0]?.n ?? 0) > 0) {
          throw new AppError({ code: 'trace_expired', httpStatus: 410, message: 'the spans for this correlation id are past retention' });
        }
        throw new AppError({ code: 'trace_not_found', httpStatus: 404, message: 'no trace for that correlation id' });
      }
      const byTrace = new Map<string, typeof rows>();
      for (const row of rows) {
        const list = byTrace.get(row.trace_id) ?? [];
        list.push(row);
        byTrace.set(row.trace_id, list);
      }
      return {
        correlationId,
        traces: [...byTrace.entries()].map(([traceId, spans]) => {
          const root = spans.find((s) => s.parent_span_id === null) ?? spans[0]!;
          return {
            traceId,
            rootName: root.name,
            startedAt: root.started_at.toISOString(),
            durationMs: root.duration_ms,
            spans: spans.map((s) => ({
              spanId: s.span_id.trim(),
              parentSpanId: s.parent_span_id?.trim() ?? null,
              name: s.name,
              service: s.service,
              durationMs: s.duration_ms,
              status: s.status,
              attributes: s.attributes,
            })),
            links: root.links,
          };
        }),
      };
    },
  );

  fastify.get('/ops/coverage', { preHandler: requireScopes('support:read') }, async (request) => {
    const { runId } = request.query as { runId?: string };
    const run = await opsQuery<{
      id: string;
      git_sha: string;
      started_at: Date;
      ok: boolean | null;
      gap_count: number | null;
    }>(
      runId !== undefined
        ? `SELECT id::text, git_sha, started_at, ok, gap_count FROM audit.coverage_runs WHERE id = $1`
        : `SELECT id::text, git_sha, started_at, ok, gap_count FROM audit.coverage_runs ORDER BY id DESC LIMIT 1`,
      runId !== undefined ? [runId] : [],
    );
    const r = run.rows[0];
    if (r === undefined) throw noCoverageRun();
    const requirements = await opsQuery<{
      requirement_id: string;
      disposition: string;
      claims: unknown;
      tests: unknown;
    }>(
      `SELECT rc.requirement_id, rc.disposition,
              COALESCE(jsonb_agg(DISTINCT jsonb_build_object('split', c.split, 'role', c.role))
                       FILTER (WHERE c.split IS NOT NULL), '[]'::jsonb) AS claims,
              COALESCE(jsonb_agg(DISTINCT jsonb_build_object('name', d.test_name, 'outcome', d.outcome))
                       FILTER (WHERE d.test_name IS NOT NULL), '[]'::jsonb) AS tests
         FROM audit.requirement_coverage rc
         LEFT JOIN audit.requirement_claims c USING (run_id, requirement_id)
         LEFT JOIN audit.coverage_discharge d USING (run_id, requirement_id)
        WHERE rc.run_id = $1
        GROUP BY rc.requirement_id, rc.disposition
        ORDER BY rc.requirement_id`,
      [r.id],
    );
    return {
      runId: Number(r.id),
      gitSha: r.git_sha,
      generatedAt: r.started_at.toISOString(),
      ok: r.ok,
      gapCount: r.gap_count,
      requirements: requirements.rows.map((row) => ({
        id: row.requirement_id,
        disposition: row.disposition,
        claims: row.claims,
        tests: row.tests,
      })),
    };
  });

  fastify.get(
    '/ops/audit/ledger',
    { preHandler: requireScopes('support:read') },
    async (request) => {
      const q = request.query as {
        refId?: string;
        accountId?: string;
        from?: string;
        to?: string;
        cursor?: string;
        limit?: string;
      };
      if (q.refId === undefined && q.accountId === undefined) {
        throw new AppError({ code: 'filter_required', httpStatus: 422, message: 'refId or accountId is required' });
      }
      // occurred_at is the DATABASE clock; the default upper bound tolerates a minute of
      // host/DB skew so a record written milliseconds ago is never invisible.
      const to = q.to !== undefined ? new Date(q.to) : new Date(Date.now() + 60_000);
      const from = q.from !== undefined ? new Date(q.from) : new Date(to.getTime() - 31 * 86_400_000);
      if (to.getTime() - from.getTime() > 31 * 86_400_000) {
        throw new AppError({ code: 'window_too_large', httpStatus: 422, message: 'the window is capped at 31 days' });
      }
      const limit = Math.min(Number(q.limit ?? 100) || 100, 500);
      const cursor = Number(q.cursor ?? 0) || 0;
      // Served by the audit-reader role, exactly as 10 serves GET /support/audit; the
      // wallet_ops role has NO grant on this table.
      const { rows } = await auditReaderQuery<{
        id: string;
        occurred_at: Date;
        correlation_id: string;
        actor_kind: string;
        actor_id: string;
        mutation: string;
        subject_kind: string;
        subject_id: string;
        ref_id: string | null;
        before_json: unknown;
        after_json: unknown;
        chain_seq: string;
        chain_key: string;
      }>(
        `SELECT id::text, occurred_at, correlation_id, actor_kind, actor_id, mutation,
                subject_kind, subject_id, ref_id, before_json, after_json, chain_seq::text, chain_key
           FROM audit.ledger_mutations
          WHERE ($1::text IS NULL OR ref_id = $1)
            AND ($2::text IS NULL OR (subject_kind = 'account' AND subject_id = $2)
                 OR (subject_kind = 'ledger_entry' AND after_json->>'accountId' = $2))
            AND occurred_at >= $3 AND occurred_at < $4 AND id > $5
          ORDER BY id LIMIT $6`,
        [q.refId ?? null, q.accountId ?? null, from, to, cursor, limit + 1],
      );
      const page = rows.slice(0, limit);
      const chainKeys = [...new Set(page.map((r) => r.chain_key))];
      let chainVerified = true;
      for (const key of chainKeys) {
        const verdict = await verifyLedgerAuditChain(key);
        if (!verdict.ok) chainVerified = false;
      }
      return {
        records: page.map((r) => ({
          occurredAt: r.occurred_at.toISOString(),
          correlationId: r.correlation_id,
          actorKind: r.actor_kind,
          actorId: r.actor_id,
          mutation: r.mutation,
          subjectKind: r.subject_kind,
          subjectId: r.subject_id,
          refId: r.ref_id,
          before: r.before_json,
          after: r.after_json,
          chainSeq: Number(r.chain_seq),
        })),
        nextCursor: rows.length > limit ? Number(page[page.length - 1]?.id ?? 0) : null,
        chainVerified,
      };
    },
  );

  fastify.get('/ops/audit/chain', { preHandler: requireScopes('support:read') }, async (request) => {
    const q = request.query as { chainKey?: string; from?: string; to?: string };
    if (q.chainKey === undefined) {
      throw new AppError({ code: 'chain_not_found', httpStatus: 404, message: 'chainKey is required' });
    }
    const exists = await auditReaderQuery<{ n: string }>(
      `SELECT count(*)::text AS n FROM audit.ledger_mutations WHERE chain_key = $1`,
      [q.chainKey],
    );
    if (Number(exists.rows[0]?.n ?? 0) === 0) {
      throw new AppError({ code: 'chain_not_found', httpStatus: 404, message: 'no such chain' });
    }
    const result = await verifyLedgerAuditChain(q.chainKey, {
      ...(q.from !== undefined ? { from: new Date(q.from) } : {}),
      ...(q.to !== undefined ? { to: new Date(q.to) } : {}),
    });
    return {
      ok: result.ok,
      checked: result.checked,
      brokenAtSeq: result.brokenAtSeq === null ? null : Number(result.brokenAtSeq),
    };
  });
};
