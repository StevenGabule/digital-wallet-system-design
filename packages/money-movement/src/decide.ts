/**
 * §6.1's load-bearing rule: `decideNextAction` is PURE — saga row + step rows + `now` in,
 * next action out. No I/O, no ambient clock. Any worker resumes any saga and computes what
 * the dead one would have; recovery is not a special path, it is the only path.
 */
import {
  COMPENSATE_MAX_ATTEMPTS,
  POST_PENDING_MAX_ATTEMPTS,
  type MoneySaga,
  type NextAction,
  type StepExecution,
} from './types.ts';

function attempts(steps: ReadonlyArray<StepExecution>, step: StepExecution['step']): number {
  return steps.filter((s) => s.step === step && s.status !== 'started').length;
}

function succeeded(steps: ReadonlyArray<StepExecution>, step: StepExecution['step']): boolean {
  return steps.some((s) => s.step === step && s.status === 'succeeded');
}

export function decideNextAction(
  saga: MoneySaga,
  steps: ReadonlyArray<StepExecution>,
  now: Date,
): NextAction {
  const due = saga.nextAttemptAt === null || saga.nextAttemptAt.getTime() <= now.getTime();

  switch (saga.status) {
    case 'settled':
    case 'failed':
    case 'returned':
    case 'needs_operator':
      return { kind: 'done' };

    case 'created':
      // Reserve runs on the request thread in the SAME transaction that inserts the saga
      // as `reserved`; a persisted `created` means that transaction half-happened, which
      // withTransaction makes impossible. Loud over silent.
      return { kind: 'park', reason: 'created_without_reserve' };

    case 'reserved': {
      if (!succeeded(steps, 'reserve')) return { kind: 'park', reason: 'reserved_without_reserve_row' };
      if (!due) return { kind: 'wait', until: saga.nextAttemptAt as Date };
      return { kind: 'run', step: 'submit_rail' };
    }

    case 'rail_submitted': {
      if (attempts(steps, 'post_pending') >= POST_PENDING_MAX_ATTEMPTS) {
        // The rail accepted; never auto-compensate past this point (§8 row 14).
        return { kind: 'park', reason: 'post_pending_exhausted' };
      }
      if (!due) return { kind: 'wait', until: saga.nextAttemptAt as Date };
      return { kind: 'run', step: 'post_pending' };
    }

    case 'pending_settlement':
      // Awaiting the rail's settlement webhook; the poller tick doubles as the hold-extend
      // heartbeat (T18). Nothing to run.
      return {
        kind: 'wait',
        until: saga.nextAttemptAt ?? new Date(now.getTime() + 3_600_000),
      };

    case 'rail_indeterminate': {
      if (saga.deadlineAt !== null && now.getTime() >= saga.deadlineAt.getTime()) {
        // §6.5's asymmetry: automatic for a top-up, a human for anything outbound.
        return saga.kind === 'topup'
          ? { kind: 'run', step: 'compensate_release' }
          : { kind: 'park', reason: 'indeterminate_deadline' };
      }
      if (!due) {
        return { kind: 'wait', until: saga.nextAttemptAt ?? (saga.deadlineAt as Date) };
      }
      return { kind: 'run', step: 'probe_rail' };
    }

    case 'compensating': {
      // Legs exist iff post_pending ever succeeded — txnId is minted at reserve, so it
      // cannot discriminate.
      const step = succeeded(steps, 'post_pending')
        ? ('compensate_reverse' as const)
        : ('compensate_release' as const);
      if (attempts(steps, step) >= COMPENSATE_MAX_ATTEMPTS) {
        return { kind: 'park', reason: 'compensation_exhausted' };
      }
      if (!due) return { kind: 'wait', until: saga.nextAttemptAt as Date };
      return { kind: 'run', step };
    }
  }
}
