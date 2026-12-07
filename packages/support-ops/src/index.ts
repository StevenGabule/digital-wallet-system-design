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
export {
  appRoleCanReadAudit,
  getBalanceAsOf,
  getCorrectionHistory,
  verifyAuditChain,
  writeAudit,
  type AuditRecordInput,
} from './audit.ts';
export {
  AccountFrozenError,
  assertNoneFrozen,
  assertNotFrozen,
  freezeAccount,
  listFreezes,
  registerSagaSnapshot,
  releaseFreeze,
  type Freeze,
  type FreezeActor,
  type FreezeOrigin,
} from './freeze.ts';
export {
  approveReversal,
  executeReversal,
  loadGroupLegs,
  rejectReversal,
  requestReversal,
  sweepReversalApprovals,
  type RequestInput,
  type ReversalRequest,
} from './reversals.ts';
export {
  assignDispute,
  attachEvidence,
  closeIfSettled,
  evidenceForFiling,
  ingestChargeback,
  ingestChargebackOutcome,
  lockDispute,
  mapDispute,
  markEvidenceSubmitted,
  openCustomerDispute,
  submitRepresentment,
  sweepDisputeDeadlines,
  transitionDispute,
  type CardNetworkChargebackEvent,
  type Dispute,
  type DisputeRow,
  type FilingEvidence,
  type SupportActor,
} from './disputes.ts';
export { CHARGEBACK_QUEUE, consumeChargebacksOnce, ensureSupportQueues } from './consumer.ts';
export { presignEvidenceGet, requireAgent, supportRoutes } from './routes.ts';
export { ensureAuditExportBucket, exportAuditHour } from './export.ts';
