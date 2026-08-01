/** `@app/merchant-payments` — split 07. Surface grows per stage; see plan.md. */
export {
  AmountBelowMinimumError,
  buildCaptureLegs,
  buildRefundLegs,
  computeFeeSplit,
  computeRefundSplit,
  type CaptureLeg,
  type FeeSchedule,
  type FeeSplit,
} from './fees.ts';
export {
  consumeCustomerToken,
  mintCustomerToken,
  mintMerchantDynamic,
  mintMerchantStatic,
  newQrTokenId,
  verifyQr,
  type QrPayload,
  type WalletQrToken,
} from './qr.ts';
export {
  createMerchant,
  getMerchant,
  mapMerchant,
  merchantByOwner,
  requireActive,
  requireOwnedMerchant,
  submitMerchantKyb,
  syncMerchantKybStatus,
  type CreateMerchantInput,
  type KybSubmissionInput,
  type Merchant,
} from './merchants.ts';
export {
  cancelIntent,
  captureIntent,
  confirmIntent,
  createIntent,
  expireStale,
  finalizeQueuedCapture,
  loadIntent,
  oneShotCharge,
  type ConfirmInput,
  type CreateIntentInput,
  type IntentDeps,
  type IntentRow,
  type OneShotInput,
  type QueuedCaptureAccepted,
} from './intents.ts';
export { postRefund, type Refund } from './refunds.ts';
export { runBatch, syncPayoutStates } from './payouts.ts';
export { merchantPaymentRoutes, type MerchantRoutesDeps } from './routes.ts';
