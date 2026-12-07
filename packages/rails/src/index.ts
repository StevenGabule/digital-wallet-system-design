/** `@app/rails` — split 04. Interfaces, Log impls, guards, files. Sims via `@app/rails/sim`. */

export * from './types.ts';
export { railId } from './ids.ts';
export {
  SystemRailClock,
  toBusinessDate,
  type ControllableRailClock,
  type Duration,
  type RailClock,
} from './clock.ts';
export { LogBankRail, LogCardRail } from './log-rails.ts';
export {
  fundingSourceReader,
  mapFsRow,
  mapOpRow,
  type FundingSourceReader,
  type OpDbRow,
} from './reader.ts';
export { RAIL_SIGNATURE_TOLERANCE_SEC, verifyRailSignature } from './signature.ts';
export { signRailWebhook } from './sim/pump.ts';
export { containsLuhnValidPan, findPanPath, luhnValid, panGuard, railLogRedaction } from './pan-guard.ts';
export {
  generateBankReturnFile,
  generateBankSettlementReport,
  generateCardSettlementReport,
} from './settlement.ts';
export {
  fsView,
  linkFundingSource,
  listFundingSources,
  unlinkFundingSource,
  verifyMicroDeposits,
  type LinkDeps,
  type LinkRequest,
} from './linking.ts';
export { fundingSourceRoutes } from './routes.ts';
export { ensureSettlementBucket } from './bootstrap.ts';
