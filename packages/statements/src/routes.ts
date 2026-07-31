/** Split 09 §5.2 — the statements surface. No Idempotency-Key: nothing here moves money. */
import type { FastifyPluginAsync } from 'fastify';
import { requireAuth, requireScopes } from '@app/auth';
import { AppError, ConflictError, ValidationError } from '@app/core';
import {
  getStatementJob,
  listStatements,
  presignStatement,
  requestStatement,
  type StatementJob,
} from './statements.ts';

function jobView(job: StatementJob): Record<string, unknown> {
  return {
    statementId: job.id,
    status: job.status,
    period: job.periodStart.slice(0, 7),
    format: job.format,
    rowCount: job.rowCount,
    byteSize: job.byteSize,
    errorCode: job.errorCode,
    requestedAt: job.requestedAt,
    completedAt: job.completedAt,
    expiresAt: job.expiresAt,
  };
}

async function ownJob(userId: string, id: string): Promise<StatementJob> {
  const job = await getStatementJob(id);
  if (job === null) {
    throw new AppError({ code: 'statement_not_found', httpStatus: 404, message: 'no such statement' });
  }
  if (job.userId !== userId) {
    throw new AppError({ code: 'statement_forbidden', httpStatus: 403, message: 'not your statement' });
  }
  return job;
}

export function statementRoutes(): FastifyPluginAsync {
  return async (fastify) => {
    fastify.post('/v1/statements', { preHandler: requireScopes('wallet:read') }, async (request, reply) => {
      const p = requireAuth(request);
      const body = request.body as { period?: string; format?: string };
      if (typeof body !== 'object' || body === null || typeof body.period !== 'string') {
        throw new ValidationError('period is required');
      }
      const { job, created } = await requestStatement({
        userId: p.userId,
        period: body.period,
        format: (body.format ?? 'csv') as 'csv',
      });
      return reply.status(created ? 202 : 200).send(jobView(job));
    });

    fastify.get('/v1/statements', { preHandler: requireScopes('wallet:read') }, async (request) => {
      const p = requireAuth(request);
      const q = request.query as { cursor?: string; limit?: string };
      const limit = Math.min(Math.max(Number(q.limit ?? 25) || 25, 1), 100);
      const page = await listStatements(p.userId, q.cursor, limit);
      return {
        items: page.items.map(jobView),
        nextCursor: page.nextCursor,
      };
    });

    fastify.get('/v1/statements/:id', { preHandler: requireScopes('wallet:read') }, async (request) => {
      const p = requireAuth(request);
      return jobView(await ownJob(p.userId, (request.params as { id: string }).id));
    });

    fastify.get('/v1/statements/:id/download', { preHandler: requireScopes('wallet:read') }, async (request) => {
      const p = requireAuth(request);
      const job = await ownJob(p.userId, (request.params as { id: string }).id);
      if (job.status === 'failed') {
        throw new AppError({
          code: 'statement_failed', httpStatus: 422,
          message: `generation failed: ${job.errorCode ?? 'unknown'}`,
        });
      }
      if (job.status !== 'ready') {
        throw new ConflictError('statement_not_ready', `the statement is ${job.status}`);
      }
      if (Date.parse(job.expiresAt) <= Date.now()) {
        throw new AppError({ code: 'statement_expired', httpStatus: 410, message: 'this statement has expired' });
      }
      // Minted NOW, 15 minutes, never persisted: a stored presigned URL is a bearer token
      // to a financial document sitting in a SELECTable column.
      const { url, expiresAt } = await presignStatement(job.id);
      return { url, expiresAt, sha256: job.sha256, byteSize: job.byteSize };
    });
  };
}
