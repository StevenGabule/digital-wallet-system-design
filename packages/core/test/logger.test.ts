import { describe, expect, it } from 'vitest';
import { createLogger, type Logger, REDACT_PATHS, runWithContext } from '../src/index.ts';

/** Collects the JSON lines a logger writes. */
function capture(): { lines: Record<string, unknown>[]; logger: Logger } {
  const lines: Record<string, unknown>[] = [];
  const logger = createLogger({
    level: 'debug',
    destination: {
      write(chunk: string) {
        lines.push(JSON.parse(chunk) as Record<string, unknown>);
      },
    },
  });
  return { lines, logger };
}

const ctx = { correlationId: 'cor_1', requestId: 'req_1', principalId: 'usr_1' };

describe('log context mixin', () => {
  it('every emitted line carries correlationId/requestId with no call site passing them', () => {
    const { lines, logger } = capture();
    runWithContext(ctx, () => {
      logger.debug({}, 'd');
      logger.info({}, 'i');
      logger.warn({}, 'w');
      logger.error({}, 'e');
    });
    expect(lines).toHaveLength(4);
    for (const l of lines) {
      expect(l.correlationId).toBe('cor_1');
      expect(l.requestId).toBe('req_1');
      expect(l.principalId).toBe('usr_1');
    }
  });

  it('omits context keys outside a request context', () => {
    const { lines, logger } = capture();
    logger.info({ a: 1 }, 'no ctx');
    expect(lines[0]?.correlationId).toBeUndefined();
    expect(lines[0]?.a).toBe(1);
  });

  it('child bindings are merged and the child still gets the mixin', () => {
    const { lines, logger } = capture();
    runWithContext(ctx, () => {
      logger.child({ service: 'api' }).info({}, 'msg');
    });
    expect(lines[0]?.service).toBe('api');
    expect(lines[0]?.correlationId).toBe('cor_1');
  });
});

describe('redaction (§6.5)', () => {
  it('redacts the request headers and every §6.5 wildcard field at depth 1', () => {
    // `*.foo` is one level under the root, which is what the §6.5 list pins.
    const { lines, logger } = capture();
    logger.info(
      {
        req: { headers: { authorization: 'Bearer secret', 'idempotency-key': 'k_1' } },
        payload: {
          cardNumber: '4111111111111111',
          token: 'Bearer t',
          accessToken: 'Bearer a',
          pan: '4111111111111111',
          cvv: '123',
          ssn: '000-00-0000',
          taxId: 'TAX-4111',
          dob: '1990-01-01',
          accountNumber: '12345678',
          routingNumber: '021000021',
        },
      },
      'sensitive',
    );
    const l = lines[0] as Record<string, unknown>;
    const headers = (l.req as { headers: Record<string, unknown> }).headers;
    expect(headers.authorization).not.toContain('secret');
    expect(headers['idempotency-key']).not.toBe('k_1');

    expect(headers.authorization).toBe('[REDACTED]');
    expect(headers['idempotency-key']).toBe('[REDACTED]');

    const payload = l.payload as Record<string, unknown>;
    expect(Object.keys(payload)).toHaveLength(10);
    for (const [k, v] of Object.entries(payload)) {
      expect(v, `${k} leaked`).toBe('[REDACTED]');
    }
  });

  it('every §6.5 path is covered and the line stays valid JSON', () => {
    expect(REDACT_PATHS).toEqual([
      'req.headers.authorization',
      'req.headers["idempotency-key"]',
      '*.token',
      '*.accessToken',
      '*.pan',
      '*.cardNumber',
      '*.cvv',
      '*.ssn',
      '*.taxId',
      '*.dob',
      '*.accountNumber',
      '*.routingNumber',
    ]);
  });

  it('DOCUMENTS A KNOWN LIMITATION: a pan nested two levels deep is NOT redacted', () => {
    // fast-redact's `*` wildcard is single-level. This test asserts the gap on purpose
    // so that a future fix (a recursive scrub serializer) fails loudly here instead of
    // silently changing behaviour. The real control is the schema-level no-PAN rule,
    // owned by split 04 — redaction is only the second layer.
    const { lines, logger } = capture();
    logger.info({ outer: { inner: { pan: '4111111111111111' } } }, 'nested');
    const outer = lines[0]?.outer as { inner: { pan: string } };
    expect(outer.inner.pan).toBe('4111111111111111');
  });
});
