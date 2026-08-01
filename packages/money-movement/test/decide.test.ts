/** §9.1 — the pure state machine, table-driven; purity asserted by double invocation. */
import { describe, expect, it } from 'vitest';
import { decideNextAction } from '../src/decide.ts';
import type { MoneySaga, NextAction, SagaStatus, StepExecution } from '../src/types.ts';

const NOW = new Date('2026-08-04T12:00:00Z');
const SOON = new Date(NOW.getTime() + 60_000);
const PAST = new Date(NOW.getTime() - 60_000);

function saga(overrides: Partial<MoneySaga>): MoneySaga {
  return {
    id: 'sag_x',
    correlationId: 'req_fixture',
    kind: 'topup',
    status: 'reserved',
    rail: 'bank',
    initiatorId: 'usr_x',
    sourceAccountId: 'acc_funding_clearing_usd',
    destinationAccountId: 'acc_wallet',
    fundingSourceId: 'fs_x',
    amountCents: 5_000 as MoneySaga['amountCents'],
    currency: 'USD',
    refId: 'ref_x',
    reversalRefId: null,
    txnId: 'txn_x',
    holdId: 'hld_x',
    railIdempotencyKey: 'sag_x:submit_rail',
    railReference: null,
    railOutcomeRank: 0,
    railReturnCode: null,
    attemptCount: 0,
    nextAttemptAt: PAST,
    indeterminateSince: null,
    deadlineAt: null,
    createdAt: PAST,
    terminalAt: null,
    ...overrides,
  };
}

function step(
  s: StepExecution['step'],
  status: StepExecution['status'],
  attempt = 1,
): StepExecution {
  return { step: s, attempt, status, requestHash: 'h', errorCode: null, finishedAt: NOW };
}

const RESERVED = [step('reserve', 'succeeded')];

describe('decideNextAction (§6.3/§6.4)', () => {
  const CASES: [string, MoneySaga, StepExecution[], NextAction][] = [
    // Terminal rows are done — T16/T17/C12 aftermath.
    ...(['settled', 'failed', 'returned', 'needs_operator'] as SagaStatus[]).map(
      (status): [string, MoneySaga, StepExecution[], NextAction] => [
        `${status} is done`,
        saga({ status, terminalAt: NOW }),
        RESERVED,
        { kind: 'done' },
      ],
    ),
    ['T2: reserved and due runs submit_rail', saga({}), RESERVED, { kind: 'run', step: 'submit_rail' }],
    [
      'T5: reserved with a future backoff waits',
      saga({ nextAttemptAt: SOON }),
      RESERVED,
      { kind: 'wait', until: SOON },
    ],
    [
      'T7: rail_submitted runs post_pending',
      saga({ status: 'rail_submitted' }),
      RESERVED,
      { kind: 'run', step: 'post_pending' },
    ],
    [
      '§8#14: post_pending exhausted parks — never auto-compensate past rail acceptance',
      saga({ status: 'rail_submitted' }),
      [...RESERVED, ...[1, 2, 3, 4, 5].map((a) => step('post_pending', 'failed', a))],
      { kind: 'park', reason: 'post_pending_exhausted' },
    ],
    [
      'T8-wait: pending_settlement waits for the webhook',
      saga({ status: 'pending_settlement', nextAttemptAt: null }),
      RESERVED,
      { kind: 'wait', until: new Date(NOW.getTime() + 3_600_000) },
    ],
    [
      'T14: indeterminate before the deadline probes',
      saga({ status: 'rail_indeterminate', deadlineAt: SOON, indeterminateSince: PAST }),
      RESERVED,
      { kind: 'run', step: 'probe_rail' },
    ],
    [
      'T15: a top-up past its deadline auto-abandons (compensate_release)',
      saga({ status: 'rail_indeterminate', deadlineAt: PAST, indeterminateSince: PAST }),
      RESERVED,
      { kind: 'run', step: 'compensate_release' },
    ],
    [
      'C12: a cash-out past its deadline parks for a HUMAN — never auto-compensates',
      saga({ kind: 'cashout', status: 'rail_indeterminate', deadlineAt: PAST, indeterminateSince: PAST }),
      RESERVED,
      { kind: 'park', reason: 'indeterminate_deadline' },
    ],
    [
      'C12 applies to merchant payouts identically',
      saga({ kind: 'merchant_payout', status: 'rail_indeterminate', deadlineAt: PAST, indeterminateSince: PAST }),
      RESERVED,
      { kind: 'park', reason: 'indeterminate_deadline' },
    ],
    [
      'T4/C4: compensating with NO posted legs releases',
      saga({ status: 'compensating' }),
      RESERVED,
      { kind: 'run', step: 'compensate_release' },
    ],
    [
      'T9/T10: compensating WITH posted legs reverses',
      saga({ status: 'compensating' }),
      [...RESERVED, step('post_pending', 'succeeded')],
      { kind: 'run', step: 'compensate_reverse' },
    ],
    [
      'T17: compensation exhausted parks',
      saga({ status: 'compensating' }),
      [...RESERVED, ...[1, 2, 3, 4, 5].map((a) => step('compensate_release', 'failed', a))],
      { kind: 'park', reason: 'compensation_exhausted' },
    ],
    [
      'created without a reserve row is loudly parked',
      saga({ status: 'created' }),
      [],
      { kind: 'park', reason: 'created_without_reserve' },
    ],
  ];

  it.each(CASES)('%s', (_name, s, steps, expected) => {
    expect(decideNextAction(s, steps, NOW)).toEqual(expected);
    // Purity: the same inputs produce the same answer, twice.
    expect(decideNextAction(s, steps, NOW)).toEqual(decideNextAction(s, steps, NOW));
  });
});
