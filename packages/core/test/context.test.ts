import { describe, expect, it } from 'vitest';
import {
  correlationId,
  currentContext,
  enterWithContext,
  type RequestContext,
  runWithContext,
} from '../src/index.ts';

const ctx = (n: string): RequestContext => ({ correlationId: `cor_${n}`, requestId: `req_${n}` });

const tick = () => new Promise<void>((r) => setTimeout(r, 0));

describe('RequestContext', () => {
  it('returns undefined / "unset" outside any context', () => {
    expect(currentContext()).toBeUndefined();
    expect(correlationId()).toBe('unset');
  });

  it('survives await', async () => {
    await runWithContext(ctx('a'), async () => {
      await tick();
      expect(correlationId()).toBe('cor_a');
      await tick();
      expect(currentContext()?.requestId).toBe('req_a');
    });
  });

  it('survives Promise.all', async () => {
    await runWithContext(ctx('b'), async () => {
      const seen = await Promise.all([
        (async () => {
          await tick();
          return correlationId();
        })(),
        (async () => {
          await tick();
          return correlationId();
        })(),
      ]);
      expect(seen).toEqual(['cor_b', 'cor_b']);
    });
  });

  it('survives setTimeout', async () => {
    const got = await runWithContext(
      ctx('c'),
      () => new Promise<string>((resolve) => setTimeout(() => resolve(correlationId()), 5)),
    );
    expect(got).toBe('cor_c');
  });

  it('concurrent runWithContext calls do not leak into each other', async () => {
    const one = runWithContext(ctx('1'), async () => {
      await tick();
      const a = correlationId();
      await tick();
      return [a, correlationId()];
    });
    const two = runWithContext(ctx('2'), async () => {
      await tick();
      const a = correlationId();
      await tick();
      return [a, correlationId()];
    });
    const [r1, r2] = await Promise.all([one, two]);
    expect(r1).toEqual(['cor_1', 'cor_1']);
    expect(r2).toEqual(['cor_2', 'cor_2']);
    expect(currentContext()).toBeUndefined();
  });

  it('returns the callback value and propagates throws', () => {
    expect(runWithContext(ctx('d'), () => 42)).toBe(42);
    expect(() =>
      runWithContext(ctx('d'), () => {
        throw new Error('boom');
      }),
    ).toThrow('boom');
  });

  it('carries principalId when present', () => {
    runWithContext({ correlationId: 'c', requestId: 'r', principalId: 'usr_1' }, () => {
      expect(currentContext()?.principalId).toBe('usr_1');
    });
  });

  it('enterWithContext overrides an enclosing run for the rest of that run', async () => {
    await runWithContext(ctx('outer'), async () => {
      enterWithContext(ctx('entered'));
      expect(correlationId()).toBe('cor_entered');
      await tick();
      expect(correlationId()).toBe('cor_entered');
    });
    expect(currentContext()).toBeUndefined();
  });

  it('enterWithContext works with NO enclosing run and survives async work (§12.10)', async () => {
    // This is the actual section-08 shape: a non-async Fastify onRequest hook calls
    // enterWith and returns; the async handler that runs later must still see the context.
    // An async hook's run() scope would have died with the hook.
    const seen = await (async () => {
      const hook = () => {
        enterWithContext(ctx('hooked'));
      };
      hook();
      await tick();
      return correlationId();
    })();
    expect(seen).toBe('cor_hooked');
  });

  it('two enterWithContext calls in sibling async scopes do not cross-contaminate', async () => {
    const request = async (n: string) => {
      enterWithContext(ctx(n));
      await tick();
      const a = correlationId();
      await tick();
      return [a, correlationId()];
    };
    // Each call is its own async resource, so each enterWith is scoped to it.
    const [r1, r2] = await Promise.all([
      runWithContext(ctx('seed1'), () => request('1')),
      runWithContext(ctx('seed2'), () => request('2')),
    ]);
    expect(r1).toEqual(['cor_1', 'cor_1']);
    expect(r2).toEqual(['cor_2', 'cor_2']);
  });
});
