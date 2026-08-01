/**
 * Split 13 §6.7 — the CI step: load the map, load the Vitest JSON report the run just
 * produced, evaluate the three assertions, persist the run, and FAIL THE BUILD on any gap
 * beyond the explicitly declared ones. Deleting the coverage test does not disable the
 * audit — this step still runs (and §8 #13's check reads the recorded run).
 */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { disposeConfig, getConfig, initConfig } from '@app/config';
import { log } from '@app/core';
import {
  checkCoverage,
  loadCoverageMap,
  loadTestReport,
  parseRequirementIds,
  recordCoverageRun,
} from '@app/observability';

const MAP_PATH = 'infra/coverage/requirements.yaml';
const REQUIREMENTS_PATH = 'requirements.md';
const REPORT_PATH = '.vitest-report.json';

export async function coverageAudit(): Promise<number> {
  await initConfig();
  const { map, sha256: mapSha256 } = await loadCoverageMap(MAP_PATH);
  const requirementIds = await parseRequirementIds(REQUIREMENTS_PATH);
  const report = await loadTestReport(REPORT_PATH);
  const reportSha256 = createHash('sha256')
    .update(await readFile(REPORT_PATH, 'utf8'))
    .digest('hex');

  const result = checkCoverage(map, requirementIds, report);
  const { runId } = await recordCoverageRun({
    gitSha: getConfig().ops.gitSha,
    map,
    mapSha256,
    reportSha256,
    report,
    result,
  });

  for (const gap of result.gaps) {
    const line = `${gap.requirementId}: ${gap.kind} — ${gap.detail}`;
    if (gap.kind === 'declared_gap') log.warn({ runId: runId.toString() }, `coverage gap (declared): ${line}`);
    else log.error({ runId: runId.toString() }, `coverage FAILURE: ${line}`);
  }
  log.info(
    {
      runId: runId.toString(),
      ok: result.ok,
      gaps: result.gaps.length,
      requirements: requirementIds.length,
    },
    result.ok ? 'coverage audit passed' : 'coverage audit FAILED',
  );
  return result.ok ? 0 : 1;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  coverageAudit()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((e: unknown) => {
      log.error({ err: e }, 'coverage audit crashed');
      process.exitCode = 1;
    })
    .finally(() => disposeConfig());
}
