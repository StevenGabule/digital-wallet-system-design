/**
 * §9's `types/gate.test-d.ts`, as a compile-time assertion in a normal unit file:
 * interface drift between 06's implementation and 02's declaration is a tsc failure.
 */
import { describe, expect, it } from 'vitest';
import type { RiskContext, RiskDecision, RiskGate } from '@app/ledger';
import { RulesRiskGate } from '../src/evaluator.ts';
import { PARAM_SCHEMAS, denylistMatches, validateDenylistValue } from '../src/config-cache.ts';

describe('the gate contract', () => {
  it('RulesRiskGate satisfies 02’s RiskGate declaration (compile-time)', () => {
    // Assignment IS the assertion; tsc fails the build on drift.
    const probe: (g: RiskGate) => void = () => undefined;
    probe(null as unknown as RulesRiskGate);
    const decision: RiskDecision = { decision: 'block', reason: 'account_frozen' };
    const ctx: Pick<RiskContext, 'action' | 'currency'> = {
      action: 'p2p_transfer',
      currency: 'USD',
    };
    expect(decision.decision).toBe('block');
    expect(ctx.action).toBe('p2p_transfer');
  });
});

describe('param schemas (§6.7)', () => {
  it('rejects out-of-range params per rule; a zero max is never a fleet-wide block', () => {
    expect(PARAM_SCHEMAS['velocity_count']?.({ windowMin: 10, max: 0 })).toBeDefined();
    expect(PARAM_SCHEMAS['velocity_count']?.({ windowMin: 10, max: 5 })).toBeUndefined();
    expect(PARAM_SCHEMAS['amount_ceiling']?.({ maxCents: 0 })).toBeDefined();
    expect(PARAM_SCHEMAS['gate.fail_mode']?.({ mode: 'sideways' })).toBeDefined();
    expect(PARAM_SCHEMAS['gate.fail_mode']?.({ mode: 'closed' })).toBeUndefined();
  });
});

describe('denylist matching', () => {
  it('matches exact ip, CIDR ranges, and devices; validates values', () => {
    const list = [
      { kind: 'ip' as const, value: '198.51.100.1' },
      { kind: 'ip_cidr' as const, value: '10.1.0.0/16' },
      { kind: 'device' as const, value: 'dev-abc' },
    ];
    expect(denylistMatches(list, 'ip', '198.51.100.1')).toBe(true);
    expect(denylistMatches(list, 'ip', '198.51.100.2')).toBe(false);
    expect(denylistMatches(list, 'ip', '10.1.255.255')).toBe(true);
    expect(denylistMatches(list, 'ip', '10.2.0.0')).toBe(false);
    expect(denylistMatches(list, 'device', 'dev-abc')).toBe(true);

    expect(validateDenylistValue('ip', 'nope')).toBeDefined();
    expect(validateDenylistValue('ip_cidr', '10.0.0.0/33')).toBeDefined();
    expect(validateDenylistValue('ip_cidr', '10.0.0.0/8')).toBeUndefined();
    expect(validateDenylistValue('device', '')).toBeDefined();
  });
});
