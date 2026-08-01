/**
 * `@app/observability` — split 13. Two jobs that are the same job: prove the system can say
 * what happened (spans, correlation, the N8 audit store, the degradation ladder, N5), and
 * prove the project built what it claimed (the coverage audit). 13 changes no other
 * split's interface; instrumentation is applied at composition roots only.
 */
export {
  currentSpan,
  currentTraceId,
  flushSpans,
  outboundHeaders,
  resolveAnchor,
  spanBufferSize,
  startLinkedTrace,
  startSpan,
  startSpanFlusher,
  withEventContext,
  withSpan,
  ZERO_TRACE,
  type AnchorKind,
  type Span,
  type SpanAttributes,
  type SpanLink,
} from './tracing.ts';
export {
  classifyRoute,
  currentMode,
  degradationPlugin,
  modeState,
  refreshMode,
  resetModeCacheForTests,
  ROUTE_CLASSES,
  setMode,
  SystemOutageError,
  SystemReadOnlyError,
  transitionAllowed,
  type DegradationMode,
  type ModeState,
  type RouteClass,
} from './mode.ts';
export {
  availability,
  flushSlo,
  recordOutcome,
  startSloFlusher,
  sweepOps,
  validateWindow,
  type AvailabilityReport,
  type Sli,
} from './sli.ts';
export {
  verifyAllLedgerAuditChains,
  verifyAuditCompleteness,
  verifyLedgerAuditChain,
} from './audit-verify.ts';
export {
  checkCoverage,
  loadCoverageMap,
  loadTestReport,
  noCoverageRun,
  parseRequirementIds,
  recordCoverageRun,
  sqlAssertions,
  type CoverageGap,
  type CoverageMap,
  type RequirementClaim,
  type RequirementEntry,
} from './coverage.ts';
export {
  ALARM_CATALOGUE,
  evaluateMetricAlarms,
  raiseAlarm,
  resetAlarmBaselinesForTests,
  resolveAlarm,
  type AlarmDefinition,
  type AlarmSeverity,
} from './alarms.ts';
export {
  consumeObservabilityOnce,
  ensureOpsQueue,
  OPS_QUEUE,
} from './consumer.ts';
export { observabilityPlugin } from './api-plugin.ts';
export { instrumentPostEntries } from './instrument.ts';
export { exportLedgerMutationsHour } from './export.ts';
export { readinessRoutes, type ReadinessCheck } from './readiness.ts';
export { opsRoutes } from './routes.ts';
export { auditReaderQuery, opsQuery } from './ops-db.ts';
