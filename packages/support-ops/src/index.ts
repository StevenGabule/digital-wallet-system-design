/** `@app/support-ops` — split 10. Surface grows per stage; see plan.md. */
export {
  allocatePartial,
  FEE_REVENUE_ACCOUNT,
  planLegs,
  planWriteOff,
  requiresFourEyes,
  SUSPENSE_ACCOUNT,
  type OriginalLeg,
  type PlanInput,
  type PlannedReversal,
  type ReversalLeg,
  type ReversalShape,
} from './plan.ts';
export {
  DISPUTE_REASON_CODES,
  NETWORK_REASON_CODES,
  TRANSITIONS,
  transitionAllowed,
  type ActorKind,
  type DisputeResolution,
  type DisputeSource,
  type DisputeStatus,
} from './transitions.ts';
