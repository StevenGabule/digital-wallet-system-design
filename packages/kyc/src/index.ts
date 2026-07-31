/** `@app/kyc` — split 03. Surface grows one stage at a time; see 03-identity-kyc/plan.md. */

export * from './types.ts';
export { getKycStatus, requireAllKycApproved, requireKycApproved } from './gate.ts';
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
  SanctionsBlockedError,
  SanctionsReviewRequiredError,
  ScreeningUnavailableError,
  SubjectNotFoundError,
  TooManyKycAttemptsError,
  UNABLE_TO_VERIFY,
} from './errors.ts';
