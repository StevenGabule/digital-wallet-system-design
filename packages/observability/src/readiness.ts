/**
 * Split 13 §5.1 — liveness answers "should this container be restarted"; readiness answers
 * "should this container receive traffic". Never conflated: /livez touches NO dependency,
 * so a Postgres incident cannot cause a restart storm; /readyz checks only what the process
 * actually uses — a probe failing on a dependency the process does not need is an outage
 * generator.
 */
import { getConfig } from '@app/config';
import { query } from '@app/db';
import type { FastifyPluginAsync } from 'fastify';
import { currentMode } from './mode.ts';

export type ReadinessCheck = 'postgres' | 'dynamodb' | 'redis' | 'opensearch';

async function checkPostgres(): Promise<boolean> {
  try {
    await query('SELECT 1');
    return true;
  } catch {
    return false;
  }
}

async function checkDynamo(): Promise<boolean> {
  try {
    const { clientConfig } = await import('@app/config');
    const { DescribeTableCommand, DynamoDBClient } = await import('@aws-sdk/client-dynamodb');
    const client = new DynamoDBClient(clientConfig());
    try {
      await client.send(
        new DescribeTableCommand({ TableName: getConfig().idempotency.tableName }),
      );
      return true;
    } finally {
      client.destroy();
    }
  } catch {
    return false;
  }
}

async function checkRedis(): Promise<boolean> {
  try {
    const { redis } = await import('@app/config');
    const r = redis();
    if (!r.isOpen) await r.connect();
    await r.ping();
    return true;
  } catch {
    return false;
  }
}

async function checkOpenSearch(): Promise<boolean> {
  try {
    const res = await fetch(`${getConfig().openSearchUrl}/_cluster/health`, {
      signal: AbortSignal.timeout(2_000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

const CHECKS: Record<ReadinessCheck, () => Promise<boolean>> = {
  postgres: checkPostgres,
  dynamodb: checkDynamo,
  redis: checkRedis,
  opensearch: checkOpenSearch,
};

/** Per-service registration: each composition root names ONLY its real dependencies. */
export function readinessRoutes(deps: {
  service: string;
  checks: readonly ReadinessCheck[];
}): FastifyPluginAsync {
  return async (fastify) => {
    // Process-local only. This route cannot fail while the process runs.
    fastify.get('/livez', async () => ({
      status: 'ok',
      service: deps.service,
      gitSha: getConfig().ops.gitSha,
    }));

    fastify.get('/readyz', async (_request, reply) => {
      const mode = currentMode();
      const results: Record<string, 'ok' | 'failed'> = {};
      let ready = true;
      for (const name of deps.checks) {
        const ok = await CHECKS[name]();
        results[name] = ok ? 'ok' : 'failed';
        if (!ok) ready = false;
      }
      // §5.1: a declared outage drains the load balancer without a deploy.
      if (mode === 'outage') ready = false;
      const body = { status: ready ? 'ready' : 'not_ready', mode, checks: results };
      return ready ? body : reply.code(503).send(body);
    });
  };
}
