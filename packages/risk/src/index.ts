/** `@app/risk` — split 06. See 06-risk-fraud/plan.md. */

export {
  createRuleConfigCache,
  denylistMatches,
  ensureSeedRules,
  KNOWN_RULE_KEYS,
  PARAM_SCHEMAS,
  validateDenylistValue,
  type DenyEntry,
  type RuleConfig,
  type RuleConfigCache,
  type RuleRow,
} from './config-cache.ts';
export { createRiskGate, RISK_BUDGET_MS, RulesRiskGate, type RiskGateDeps } from './evaluator.ts';
export {
  clearStepUp,
  freezeAccount,
  getSubjectState,
  invalidateSubjectState,
  requireStepUp,
  unfreezeAccount,
  UnfreezeNotPermittedError,
  type FreezeInput,
  type FreezeSource,
} from './state.ts';
export { RulesScorer, type ScoreInput, type ScoreResult, type Scorer } from './scorer.ts';
export {
  consumeOnce,
  processRiskEvent,
  RISK_DLQ,
  RISK_MAX_RECEIVES,
  RISK_QUEUE,
  type ProcessOutcome,
  type RiskEventEnvelope,
} from './consumer.ts';
export { riskAdminRoutes } from './admin-routes.ts';
export { ensureRiskQueues, riskQueueUrl } from './bootstrap.ts';
