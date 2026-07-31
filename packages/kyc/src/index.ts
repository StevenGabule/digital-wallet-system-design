/** `@app/kyc` — split 03. Surface grows one stage at a time; see 03-identity-kyc/plan.md. */

export * from './types.ts';
export { getKycStatus, requireAllKycApproved, requireKycApproved } from './gate.ts';
export { submitCip, submitKyb, validateCipPerson } from './cip.ts';
export {
  decryptEnvelope,
  ENC_VERSION,
  encryptEnvelope,
  envelopeAad,
  externalPartyFingerprint,
  govIdFingerprint,
  nameFingerprint,
  type Envelope,
} from './crypto.ts';
export {
  completeDocumentUpload,
  MAX_DOC_BYTES,
  requestDocumentUpload,
  sweepAbandonedUploads,
} from './documents.ts';
export { ensureKycDocsBucket, ensureKycKmsKey, ensureKycResources } from './bootstrap.ts';
export { LogKycProvider, SimulatedKycProvider, type KycScript, type SimulatedKycProviderControl } from './providers.ts';
export {
  LogSanctionsScreener,
  SimulatedSanctionsScreener,
  type SimulatedSanctionsScreenerControl,
} from './screeners.ts';
export {
  applyProviderVerdict,
  assertSubjectExists,
  createVerdictPoller,
  submitApplication,
  type KycDeps,
} from './application.ts';
export { decideReview, listOpenReviews, rescreenBatch, type ReviewRow } from './reviews.ts';
export { MOVEMENT_SCREEN_TIMEOUT_MS, screenMovement, type ScreeningDeps } from './screening.ts';
export {
  p2pIdentityGate,
  providerFromConfig,
  screenerFromConfig,
} from './ledger-adapter.ts';
export { kycRoutes } from './routes.ts';
export {
  insertScreeningRow,
  openAmlCase,
  openReview,
  type ReviewKind,
  type ScreeningRowInput,
} from './evidence.ts';
export {
  openProfile,
  reinstateSubject,
  reopenSubject,
  suspendSubject,
} from './lifecycle.ts';
export {
  applyTransition,
  type KycActorType,
  type ProfileRow,
  type TransitionArgs,
  type TransitionEvent,
  TRANSITIONS,
} from './transitions.ts';
export {
  DuplicateGovernmentIdError,
  EncryptionUnavailableError,
  InvalidKycTransitionError,
  KycError,
  KycNotApprovedError,
  KycProviderTimeoutError,
  KycProviderUnavailableError,
  RecipientKycRequiredError,
  SanctionsBlockedError,
  SanctionsReviewRequiredError,
  ScreeningUnavailableError,
  SubjectNotFoundError,
  TooManyKycAttemptsError,
  UNABLE_TO_VERIFY,
} from './errors.ts';
