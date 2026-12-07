/**
 * §9.7 — re-verifying the by-construction claims, each with a control proving the
 * verifying test CAN fail. Repo-wide bans are data-driven source scans; grant claims run
 * against the live catalog.
 */
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { query } from '@app/db';
import { useTestSchema } from '@app/test-support';
import { describe, expect, it } from 'vitest';

const db = useTestSchema();
const REPO = fileURLToPath(new URL('../../..', import.meta.url));

async function sourceFiles(
  root: string,
  include = (name: string): boolean => name.endsWith('.ts') && !name.endsWith('.test.ts'),
): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (include(entry.name)) out.push(full);
    }
  };
  await walk(root);
  return out;
}

describe('the by-construction audit (§6.8)', () => {
  it('the §3.4 role inventory exists with the pinned ledger grants', async () => {
    const { rows: roles } = await query<{ rolname: string }>(
      `SELECT rolname FROM pg_roles WHERE rolname = ANY($1) ORDER BY rolname`,
      [['app_rw', 'read_side_ro', 'notifier_rw', 'wallet_audit_reader', 'wallet_ops', 'wallet_recon']],
    );
    expect(roles.map((r) => r.rolname)).toEqual([
      'app_rw',
      'notifier_rw',
      'read_side_ro',
      'wallet_audit_reader',
      'wallet_ops',
      'wallet_recon',
    ]);

    const grant = async (role: string, verb: string): Promise<boolean> => {
      const { rows } = await query<{ held: boolean }>(
        `SELECT has_table_privilege($1, 'ledger_entries', $2) AS held`,
        [role, verb],
      );
      return rows[0]?.held === true;
    };
    // wallet_app ≡ app_rw (the alias, pinned here): SELECT+INSERT, never UPDATE/DELETE.
    expect(await grant('app_rw', 'SELECT')).toBe(true);
    expect(await grant('app_rw', 'INSERT')).toBe(true);
    expect(await grant('app_rw', 'UPDATE')).toBe(false);
    expect(await grant('app_rw', 'DELETE')).toBe(false);
    // read_side_ro: SELECT only. notifier_rw: nothing. wallet_ops: nothing. reader: nothing.
    expect(await grant('read_side_ro', 'SELECT')).toBe(true);
    expect(await grant('read_side_ro', 'INSERT')).toBe(false);
    for (const role of ['notifier_rw', 'wallet_ops', 'wallet_audit_reader']) {
      expect(await grant(role, 'SELECT'), role).toBe(false);
      expect(await grant(role, 'INSERT'), role).toBe(false);
    }
    // 11 posts through postEntries ON THE APP POSTURE; wallet_recon itself holds no
    // direct ledger grant — the §3.4 table's stricter shape, pinned as shipped.
    expect(await grant('wallet_recon', 'INSERT')).toBe(false);
    expect(await grant('wallet_recon', 'SELECT')).toBe(false);
  });

  it('the negative control 09 could not write about itself: a GRANT inside a rolled-back transaction makes the assertion fail', async () => {
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`GRANT INSERT ON ledger_entries TO notifier_rw`);
      const { rows } = await client.query<{ held: boolean }>(
        `SELECT has_table_privilege('notifier_rw', 'ledger_entries', 'INSERT') AS held`,
      );
      expect(rows[0]?.held).toBe(true); // the grant test CAN fail — it proves something
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
    const { rows: after } = await query<{ held: boolean }>(
      `SELECT has_table_privilege('notifier_rw', 'ledger_entries', 'INSERT') AS held`,
    );
    expect(after[0]?.held).toBe(false);
  });

  it('the four-eyes constraints exist after every migration in the repo has run', async () => {
    const { rows } = await query<{ conname: string }>(
      `SELECT conname FROM pg_constraint
        WHERE conname IN ('rvr_no_self_approval', 'rvr_four_eyes', 'icb_no_self_approval', 'icb_four_eyes')
          AND connamespace = current_schema()::regnamespace
        ORDER BY conname`,
    );
    // Split 16 (plan D8) copies 10's two onto card_chargebacks.
    expect(rows.map((r) => r.conname)).toEqual([
      'icb_four_eyes', 'icb_no_self_approval', 'rvr_four_eyes', 'rvr_no_self_approval',
    ]);
    // The executed-ref uniqueness shipped as a UNIQUE INDEX, same enforcement power.
    const { rows: idx } = await query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes
        WHERE indexname = 'rvr_executed_ref_uniq' AND schemaname = current_schema()`,
    );
    expect(idx).toHaveLength(1);
  });

  it('no package or service outside the allow-list imports a ledger write primitive', async () => {
    const ALLOWED = new Set([
      'packages/ledger',
      'packages/merchant-payments',
      'packages/money-movement',
      'packages/reconciliation',
      'packages/requests',
      'packages/support-ops',
      'packages/hot-accounts',
      'packages/cards', // split 14: holds per authorization, postings per clearing/refund
      'packages/observability', // the §9 harnesses drive postings; src is verified below
      'packages/test-support',
      // The §6.8 allow-list names these services as legitimate posting processes.
      'services/ledger',
      'services/support',
      'services/saga-worker',
      'services/merchant-payments',
      'services/requests',
      'services/reconciliation',
    ]);
    const offenders: string[] = [];
    for (const root of ['packages', 'services']) {
      for (const file of await sourceFiles(join(REPO, root))) {
        const rel = file.slice(REPO.length).replace(/^\//, '');
        const top = rel.split('/').slice(0, 2).join('/');
        if (ALLOWED.has(top)) continue;
        const src = await readFile(file, 'utf8');
        if (/\b(postEntries|placeHold|settleHold|releaseHold)\b/.test(src)) {
          // Import lines only — a comment naming the function is not a call site.
          if (/import\s+[^;]*\b(postEntries|placeHold|settleHold|releaseHold)\b[^;]*from/.test(src)) {
            offenders.push(rel);
          }
        }
      }
    }
    expect(offenders, offenders.join('\n')).toEqual([]);
    // 13's own src holds no ledger write import either (DoD 13).
    for (const file of await sourceFiles(join(REPO, 'packages/observability/src'))) {
      const src = await readFile(file, 'utf8');
      expect(/import\s+[^;]*\b(postEntries|placeHold|settleHold|releaseHold)\b[^;]*from/.test(src), file).toBe(false);
    }
  });

  it('no PutEvents / SNS.publish / SQS SendMessage outside the publisher and the declared queue owners', async () => {
    // Events-only-via-enqueueEvent (§6.8): PutEvents/SNS belong to the publisher alone.
    const EVENT_SENDERS = new Set(['packages/outbox', 'packages/test-support', 'packages/config']);
    // SendMessage is narrower still: the two spec'd queue-owning senders.
    const SQS_SENDERS = new Set([
      'packages/hot-accounts', // 12 §6.4's accept + §6.5's marker re-send
      'packages/test-support',
    ]);
    const eventsRe = /\bPutEventsCommand\b|\bPublishCommand\b/;
    const sqsRe = /\bSendMessageCommand\b|\bSendMessageBatchCommand\b/;

    // Negative control: the scanner's regexes DO match the banned shapes — this guard
    // cannot pass vacuously.
    expect(eventsRe.test("import { PutEventsCommand } from '@aws-sdk/client-eventbridge'")).toBe(true);
    expect(sqsRe.test("await sqs().send(new SendMessageCommand({}))")).toBe(true);

    const offenders: string[] = [];
    let sawAllowedSqsSender = false;
    for (const root of ['packages', 'services']) {
      for (const file of await sourceFiles(join(REPO, root))) {
        const rel = file.slice(REPO.length).replace(/^\//, '');
        const top = rel.split('/').slice(0, 2).join('/');
        const src = await readFile(file, 'utf8');
        if (eventsRe.test(src) && !EVENT_SENDERS.has(top)) offenders.push(`${rel} (events/sns)`);
        if (sqsRe.test(src)) {
          if (SQS_SENDERS.has(top)) sawAllowedSqsSender = true;
          else offenders.push(`${rel} (sqs send)`);
        }
      }
    }
    expect(offenders, offenders.join('\n')).toEqual([]);
    // Non-vacuity: the scan actually visited a real sender.
    expect(sawAllowedSqsSender).toBe(true);
  });

  it('no test switches a trigger on or off on a GLOBAL audit table — every parallel suite shares it', async () => {
    // ALTER TABLE … DISABLE TRIGGER is not scoped to the suite that runs it. With 0019's chain
    // trigger off, every concurrent posting's appends land at chain_seq 0, collide, and
    // exhaust their retries in whichever unrelated suite is mid-drain. asReplicaSession
    // (@app/test-support) bypasses triggers for one transaction on one connection instead.
    const toggleRe = /ALTER\s+TABLE\s+"?audit"?\.\S+\s+(?:DISABLE|ENABLE)\s+TRIGGER/i;
    // Negative control, assembled so this file does not match itself.
    expect(toggleRe.test(['ALTER TABLE audit.ledger_mutations', 'DISABLE TRIGGER x'].join(' '))).toBe(true);
    expect(toggleRe.test('ALTER TABLE "part_3" DISABLE TRIGGER trg_balanced')).toBe(false); // suite-local

    const offenders: string[] = [];
    let scanned = 0;
    for (const root of ['packages', 'services']) {
      for (const file of await sourceFiles(join(REPO, root), (name) => name.endsWith('.ts'))) {
        scanned += 1;
        if (toggleRe.test(await readFile(file, 'utf8'))) offenders.push(file.slice(REPO.length));
      }
    }
    expect(offenders, offenders.join('\n')).toEqual([]);
    expect(scanned).toBeGreaterThan(300); // non-vacuity: the scan reached the test files
  });

  it('panGuard is mounted at every client-text ingress that lands in a PAN-allow-listed column', async () => {
    // 04's allow-list names the guard; this asserts the named routes actually mount it.
    const merchantRoutes = await readFile(join(REPO, 'packages/merchant-payments/src/routes.ts'), 'utf8');
    expect(merchantRoutes.includes('panGuard()')).toBe(true);
    const hotRoutes = await readFile(join(REPO, 'packages/hot-accounts/src/routes.ts'), 'utf8');
    expect(hotRoutes.includes('panGuard()')).toBe(true);
    // 13's own client-text ingress (PUT /ops/mode `reason`) mounts it too — the allowlist
    // statement for ops_degradation_mode.reason is true, not aspirational.
    const opsRoutes = await readFile(join(REPO, 'packages/observability/src/routes.ts'), 'utf8');
    expect(opsRoutes.includes('panGuard()')).toBe(true);
    // Split 14: every card route that takes a body mounts it — one per body-taking route
    // (issue, activate, freeze, unfreeze via one loop, cancel, controls).
    const cardRoutesSrc = await readFile(join(REPO, 'packages/cards/src/routes.ts'), 'utf8');
    expect(cardRoutesSrc.match(/panGuard\(\)/g)?.length).toBe(5);
    // Split 16 (plan D19): the two chargeback routes with a body, request and reject. The
    // reject reason lands in card_chargebacks.rejected_reason.
    const chargebackRoutesSrc = await readFile(join(REPO, 'packages/cards/src/chargeback-routes.ts'), 'utf8');
    expect(chargebackRoutesSrc.match(/panGuard\(\)/g)?.length).toBe(2);
    expect(chargebackRoutesSrc).toMatch(/'\/support\/disputes\/:id\/chargeback',\s*\{ preHandler: \[[^\]]*panGuard\(\)/);
    expect(chargebackRoutesSrc).toMatch(/'\/support\/card-chargebacks\/:id\/reject',\s*\{ preHandler: \[[^\]]*panGuard\(\)/);
  });

  it('no route anywhere accepts accountId + direction + amountCents — the raw-posting shape', async () => {
    const offenders: string[] = [];
    for (const root of ['packages', 'services']) {
      for (const file of await sourceFiles(join(REPO, root))) {
        if (!file.endsWith('routes.ts')) continue;
        const src = await readFile(file, 'utf8');
        // A body type declaring all three of the §6.8 fields is the smoking gun.
        const bodies = src.match(/request\.body as \{[^}]*\}/gs) ?? [];
        for (const body of bodies) {
          if (body.includes('accountId') && body.includes('direction') && body.includes('amountCents')) {
            offenders.push(file.slice(REPO.length));
          }
        }
      }
    }
    expect(offenders, offenders.join('\n')).toEqual([]);
  });

  it('every alarm name raised anywhere in the repository appears in the catalogue with a runbook line', async () => {
    const { ALARM_CATALOGUE } = await import('../src/alarms.ts');
    const names = new Set(ALARM_CATALOGUE.map((a) => a.name));
    for (const def of ALARM_CATALOGUE) {
      expect(def.runbook.length, def.name).toBeGreaterThan(40); // a runbook, not a nod
    }
    const raised = new Set<string>();
    for (const root of ['packages', 'services']) {
      for (const file of await sourceFiles(join(REPO, root))) {
        const src = await readFile(file, 'utf8');
        for (const m of src.matchAll(/raiseAlarm\(\s*'([a-z_]+)'/g)) raised.add(m[1] as string);
        for (const m of src.matchAll(/EVENT_ALARMS[^}]*}/gs)) {
          for (const inner of m[0].matchAll(/:\s*'([a-z_]+)'/g)) raised.add(inner[1] as string);
        }
      }
    }
    const uncatalogued = [...raised].filter((n) => !names.has(n));
    expect(uncatalogued, uncatalogued.join(', ')).toEqual([]);
  });
});

describe('screening precedes every movement — the §6.8 generalisation 03 deferred to 13', () => {
  it('after a driven run, every user-facing ref has a sanctions row per counterparty; the check CAN fail', async () => {
    const { Money, newId, runWithContext } = await import('@app/core');
    const { withTransaction } = await import('@app/db');
    const { ensureChartOfAccounts, executeTransfer, allowAllRiskGate, postgresWalletDirectory } =
      await import('@app/ledger');
    const { p2pIdentityGate, screenerFromConfig } = await import('@app/kyc');
    const { systemClock } = await import('@app/clock');
    await ensureChartOfAccounts(db.pool);

    const mkUser = async (funded: number): Promise<{ userId: string; handle: string }> => {
      const userId = newId('usr');
      const handle = `scr${Math.random().toString(36).slice(2, 10)}`;
      await db.pool.query(`INSERT INTO users (id, handle) VALUES ($1, $2)`, [userId, handle]);
      // 'log-v1' is the log screener's CURRENT list version: the cached-clear §6.5 path,
      // which still writes the evidence row this test generalises over.
      await db.pool.query(
        `INSERT INTO kyc_profiles (subject_id, subject_type, status, decided_at, screened_list_version, screened_at)
         VALUES ($1, 'user', 'approved', now(), 'log-v1', now())`,
        [userId],
      );
      const walletId = newId('acc');
      await db.pool.query(
        `INSERT INTO accounts (id, kind, owner_id, currency, balance_cents) VALUES ($1, 'user_wallet', $2, 'USD', $3)`,
        [walletId, userId, funded],
      );
      return { userId, handle };
    };
    const sender = await mkUser(10_000);
    const receiver = await mkUser(0);

    // THREE movements through 02's real path with 03's REAL identity gate.
    for (let i = 0; i < 3; i += 1) {
      await runWithContext({ correlationId: newId('req'), requestId: newId('req'), principalId: sender.userId }, () =>
        executeTransfer(
          { userId: sender.userId, scopes: ['wallet:write'] },
          { toHandle: receiver.handle, amountCents: 100 + i, currency: 'USD' },
          {
            directory: postgresWalletDirectory,
            riskGate: allowAllRiskGate,
            identityGate: p2pIdentityGate({ screener: screenerFromConfig(), clock: systemClock }),
          },
        ),
      );
    }

    // The generalised assertion: every posted ref whose legs touch two user wallets has a
    // screening row per counterparty.
    const gaps = async (): Promise<Array<{ ref_id: string }>> => {
      const { rows } = await query<{ ref_id: string }>(
        `SELECT DISTINCT e.ref_id
           FROM ledger_entries e
           JOIN accounts a ON a.id = e.account_id AND a.kind = 'user_wallet'
          WHERE 2 = (SELECT count(DISTINCT a2.id) FROM ledger_entries e2
                       JOIN accounts a2 ON a2.id = e2.account_id AND a2.kind = 'user_wallet'
                      WHERE e2.ref_id = e.ref_id)
            AND NOT EXISTS (SELECT 1 FROM sanctions_screenings s WHERE s.ref_id = e.ref_id)`,
      );
      return rows;
    };
    expect(await gaps()).toEqual([]);

    // Negative control: a wallet-to-wallet posting that BYPASSES the gate is caught.
    const { postEntries } = await import('@app/ledger');
    const w1 = newId('acc');
    const w2 = newId('acc');
    for (const id of [w1, w2]) {
      await db.pool.query(
        `INSERT INTO accounts (id, kind, owner_id, currency, balance_cents) VALUES ($1, 'user_wallet', $2, 'USD', 500)`,
        [id, newId('usr')],
      );
    }
    const bypassed = newId('ref');
    await runWithContext({ correlationId: newId('req'), requestId: newId('req') }, () =>
      withTransaction(
        (tx) =>
          postEntries(tx, {
            refId: bypassed,
            legs: [
              { accountId: w1, direction: 'debit', amountCents: Money.fromCents(5) },
              { accountId: w2, direction: 'credit', amountCents: Money.fromCents(5) },
            ],
          }),
        { isolation: 'serializable' },
      ),
    );
    expect((await gaps()).map((g) => g.ref_id)).toContain(bypassed);
  }, 60_000);
});
