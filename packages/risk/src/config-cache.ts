/**
 * Split 06 §6.7 — rule configuration without a deploy. Each process polls
 * `SELECT max(version), count(*)` every 5 s and reloads the whole table (and the unexpired
 * denylist) when the pair changes. Propagation bound ≤ 5 s + jitter.
 *
 * BOOT IS FAIL-CLOSED: a load returning zero rows or erroring refuses to start — an empty
 * rule table is an allow-all gate with a green health check.
 */
import { isIP } from 'node:net';
import { log } from '@app/core';
import { query } from '@app/db';

export interface RuleRow {
  rule_key: string;
  enabled: boolean;
  action: 'block' | 'flag';
  params: Record<string, unknown>;
  version: string; // bigint comes back as string
}

export interface DenyEntry {
  kind: 'device' | 'ip' | 'ip_cidr';
  value: string;
}

export interface RuleConfig {
  rules: ReadonlyMap<string, RuleRow>;
  denylist: readonly DenyEntry[];
  failMode: 'open' | 'closed';
}

export const KNOWN_RULE_KEYS = new Set([
  'account_frozen',
  'step_up_required',
  'velocity_count',
  'velocity_amount',
  'amount_ceiling',
  'device_denylist',
  'ip_denylist',
  'device_shared',
  'ip_multi_user',
  'device_strikes',
  'gate.fail_mode',
]);

const POLL_INTERVAL_MS = 5_000;

/**
 * The migration seeds these rows, but `useTestSchema` TRUNCATEs between tests (02's
 * `ensureChartOfAccounts` lesson) — suites re-ensure them. Mirrors 0010's seed exactly.
 */
export async function ensureSeedRules(): Promise<void> {
  await query(
    `INSERT INTO risk_rules (rule_key, enabled, action, params, updated_by) VALUES
       ('account_frozen',   true, 'block', '{}',                                      'system:migration'),
       ('step_up_required', true, 'block', '{}',                                      'system:migration'),
       ('velocity_count',   true, 'block', '{"windowMin": 10, "max": 5}',             'system:migration'),
       ('velocity_amount',  true, 'block', '{"windowHours": 24, "maxCents": 200000}', 'system:migration'),
       ('amount_ceiling',   true, 'block', '{"maxCents": 500000, "perAction": {}}',   'system:migration'),
       ('device_denylist',  true, 'block', '{}',                                      'system:migration'),
       ('ip_denylist',      true, 'block', '{}',                                      'system:migration'),
       ('device_shared',    true, 'block', '{"windowDays": 30, "maxUsers": 4}',       'system:migration'),
       ('ip_multi_user',    true, 'flag',  '{"windowHours": 24, "maxUsers": 10}',     'system:migration'),
       ('device_strikes',   true, 'block', '{"maxStrikes": 3}',                       'system:migration'),
       ('gate.fail_mode',   true, 'flag',  '{"mode": "open"}',                        'system:migration')
     ON CONFLICT (rule_key) DO NOTHING`,
  );
}

async function loadAll(): Promise<RuleConfig> {
  const { rows } = await query<RuleRow>(
    `SELECT rule_key, enabled, action, params, version::text AS version FROM risk_rules`,
  );
  if (rows.length === 0) {
    throw new Error('risk_rules is empty: refusing to boot an allow-all gate (§6.7)');
  }
  const rules = new Map<string, RuleRow>();
  for (const row of rows) {
    if (!KNOWN_RULE_KEYS.has(row.rule_key)) {
      // A config row can land ahead of the deploy that implements it.
      log.warn({ reasonCode: row.rule_key }, 'unknown risk rule_key ignored');
      continue;
    }
    rules.set(row.rule_key, row);
  }
  const { rows: deny } = await query<DenyEntry>(
    `SELECT kind, value FROM risk_denylist WHERE expires_at IS NULL OR expires_at > now()`,
  );
  const failMode =
    (rules.get('gate.fail_mode')?.params as { mode?: string } | undefined)?.mode === 'closed'
      ? ('closed' as const)
      : ('open' as const);
  return { rules, denylist: deny, failMode };
}

export interface RuleConfigCache {
  start(): Promise<void>;
  current(): RuleConfig;
  /** Test/admin hook: reload immediately instead of waiting out the poll. */
  forceReload(): Promise<void>;
  stop(): void;
}

export function createRuleConfigCache(): RuleConfigCache {
  let config: RuleConfig | undefined;
  let stamp = '';
  let timer: NodeJS.Timeout | undefined;

  async function poll(): Promise<void> {
    const { rows } = await query<{ v: string | null; n: string }>(
      `SELECT max(version)::text AS v, count(*)::text AS n FROM risk_rules`,
    );
    const next = `${rows[0]?.v ?? ''}|${rows[0]?.n ?? ''}`;
    if (next !== stamp) {
      config = await loadAll();
      stamp = next;
    }
  }

  return {
    async start(): Promise<void> {
      await poll(); // throws on empty/unreadable — boot fails
      timer = setInterval(() => {
        void poll().catch((err: unknown) => log.warn({ err }, 'risk rule poll failed'));
      }, POLL_INTERVAL_MS);
      timer.unref();
    },
    current(): RuleConfig {
      if (config === undefined) throw new Error('RuleConfigCache read before start()');
      return config;
    },
    forceReload: async (): Promise<void> => {
      config = await loadAll();
    },
    stop(): void {
      if (timer !== undefined) clearInterval(timer);
    },
  };
}

// ── Param schemas (§6.7): validation at the PATCH edge, per rule ──────────────────────────

type Validator = (params: Record<string, unknown>) => string | undefined;

const positiveInt = (v: unknown): boolean => typeof v === 'number' && Number.isInteger(v) && v > 0;

export const PARAM_SCHEMAS: Record<string, Validator> = {
  account_frozen: () => undefined,
  step_up_required: () => undefined,
  velocity_count: (p) =>
    positiveInt(p.windowMin) && positiveInt(p.max) ? undefined : 'windowMin and max must be positive integers',
  velocity_amount: (p) =>
    positiveInt(p.windowHours) && positiveInt(p.maxCents)
      ? undefined
      : 'windowHours and maxCents must be positive integers',
  amount_ceiling: (p) =>
    positiveInt(p.maxCents) && typeof (p.perAction ?? {}) === 'object'
      ? undefined
      : 'maxCents must be a positive integer',
  device_denylist: () => undefined,
  ip_denylist: () => undefined,
  device_shared: (p) =>
    positiveInt(p.windowDays) && positiveInt(p.maxUsers)
      ? undefined
      : 'windowDays and maxUsers must be positive integers',
  ip_multi_user: (p) =>
    positiveInt(p.windowHours) && positiveInt(p.maxUsers)
      ? undefined
      : 'windowHours and maxUsers must be positive integers',
  device_strikes: (p) => (positiveInt(p.maxStrikes) ? undefined : 'maxStrikes must be a positive integer'),
  'gate.fail_mode': (p) =>
    p.mode === 'open' || p.mode === 'closed' ? undefined : 'mode must be open or closed',
};

// ── Denylist matching (R5/R6), including CIDR ─────────────────────────────────────────────

function ipToLong(ip: string): number | undefined {
  if (isIP(ip) !== 4) return undefined;
  return ip.split('.').reduce((acc, octet) => acc * 256 + Number(octet), 0);
}

export function denylistMatches(list: readonly DenyEntry[], kind: 'device' | 'ip', value: string): boolean {
  for (const entry of list) {
    if (kind === 'device' && entry.kind === 'device' && entry.value === value) return true;
    if (kind === 'ip') {
      if (entry.kind === 'ip' && entry.value === value) return true;
      if (entry.kind === 'ip_cidr') {
        const [net, bitsRaw] = entry.value.split('/');
        const bits = Number(bitsRaw);
        const netLong = ipToLong(net ?? '');
        const valueLong = ipToLong(value);
        if (netLong === undefined || valueLong === undefined || !Number.isInteger(bits)) continue;
        // ponytail: IPv4 only; add IPv6 CIDR when an IPv6 denylist entry actually exists.
        const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
        if ((valueLong & mask) === (netLong & mask)) return true;
      }
    }
  }
  return false;
}

export function validateDenylistValue(kind: string, value: string): string | undefined {
  if (kind === 'device') return value.length > 0 ? undefined : 'device id must be non-empty';
  if (kind === 'ip') return isIP(value) !== 0 ? undefined : 'not a valid IP address';
  if (kind === 'ip_cidr') {
    const [net, bits] = value.split('/');
    if (isIP(net ?? '') === 4 && Number(bits) >= 0 && Number(bits) <= 32) return undefined;
    return 'not a valid IPv4 CIDR';
  }
  return 'kind must be device, ip or ip_cidr';
}
