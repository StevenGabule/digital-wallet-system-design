/** Split 10 §6.6 — the dispute transition table, verbatim, as data. */

export type DisputeSource = 'customer' | 'network' | 'cardholder'; // split 16: cardholder
export type DisputeStatus =
  | 'open' | 'under_review' | 'evidence_submitted' | 'won' | 'lost' | 'closed';
export type DisputeResolution =
  | 'reversed_full' | 'reversed_partial' | 'denied' | 'withdrawn'
  | 'response_window_expired' | 'network_upheld' | 'network_reversed';

export type ActorKind = 'user' | 'agent' | 'system';

export interface TransitionRule {
  readonly from: DisputeStatus;
  readonly to: DisputeStatus;
  readonly actor: ActorKind;
  readonly source?: DisputeSource;
}

/** §6.6 rows with a `from` (creation rows are code paths, not transitions). */
export const TRANSITIONS: readonly TransitionRule[] = [
  { from: 'open', to: 'under_review', actor: 'agent' },
  { from: 'open', to: 'closed', actor: 'user', source: 'customer' }, // withdraw
  { from: 'under_review', to: 'evidence_submitted', actor: 'agent', source: 'network' },
  { from: 'under_review', to: 'won', actor: 'agent', source: 'customer' }, // denied
  { from: 'under_review', to: 'lost', actor: 'agent', source: 'customer' }, // upheld
  { from: 'evidence_submitted', to: 'won', actor: 'system', source: 'network' },
  { from: 'evidence_submitted', to: 'lost', actor: 'system', source: 'network' },
  { from: 'open', to: 'lost', actor: 'system', source: 'network' }, // deadline
  { from: 'under_review', to: 'lost', actor: 'system', source: 'network' },
  { from: 'evidence_submitted', to: 'lost', actor: 'system', source: 'network' },
  // Split 16 §6.2: a cardholder disputing a card purchase. Only a filing reaches
  // evidence_submitted (system), so 10's generic agent route cannot fake one.
  { from: 'open', to: 'closed', actor: 'user', source: 'cardholder' }, // withdraw
  { from: 'under_review', to: 'won', actor: 'agent', source: 'cardholder' }, // denied
  { from: 'under_review', to: 'evidence_submitted', actor: 'system', source: 'cardholder' }, // filed
  { from: 'evidence_submitted', to: 'won', actor: 'system', source: 'cardholder' }, // R = A
  { from: 'evidence_submitted', to: 'lost', actor: 'system', source: 'cardholder' }, // R < A, or the window
  { from: 'won', to: 'closed', actor: 'system' },
  { from: 'lost', to: 'closed', actor: 'system' },
];

export function transitionAllowed(
  from: DisputeStatus,
  to: DisputeStatus,
  actor: ActorKind,
  source: DisputeSource,
): boolean {
  return TRANSITIONS.some(
    (t) =>
      t.from === from &&
      t.to === to &&
      t.actor === actor &&
      (t.source === undefined || t.source === source),
  );
}

/** The reason-code allow-lists (open Q1: a small representative set, seedable to the sim). */
export const DISPUTE_REASON_CODES = [
  'unauthorized', 'not_received', 'wrong_amount', 'duplicate', 'quality', 'other',
] as const;
export const NETWORK_REASON_CODES = [
  '10.4', '12.6', '13.1', '13.6', 'fraud', 'chargeback',
] as const;
