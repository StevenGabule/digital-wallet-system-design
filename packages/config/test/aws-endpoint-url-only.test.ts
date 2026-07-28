import { readdirSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * §6.6 mechanism 3 of 3 — the source-tree scan that backstops the two ESLint fences.
 *
 * Lint is defeated by one inline `eslint-disable`; a failing test is a broken build. The two
 * fences live in `eslint.config.js`: `no-restricted-properties` on `process.env` (fence 1)
 * and `no-restricted-syntax` on the banned identifiers (fence 2).
 *
 * WHAT THIS ACTUALLY BACKSTOPS, precisely — do not read more into it:
 *   - §12.5's five needles, plain substring and CASE-SENSITIVE. Fence 2 bans six spellings;
 *     only `NODE_ENV` and `isLocal` are needles here, so `IS_LOCAL`, `isProduction`,
 *     `isTest` and `LOCALSTACK` are defended by lint alone.
 *   - the inline-disable escape itself (`disablesLintFences`), which is the hole the plan's
 *     rationale names. That covers BOTH fences, including fence 1's `process.env` — for
 *     which there is deliberately no needle, because `process.env` is discussed in prose in
 *     several legitimate comments and a substring needle cannot tell prose from a read.
 *   - `endpointUrl` escaping `packages/config` (`localCloudBranchingIsConfined`), which is
 *     DoD 10's real invariant and which no lint rule covers.
 *
 * WHEN THIS FAILS, FIX THE OFFENDING PACKAGE — never widen the scope or drop a needle. The
 * whole point is that `AWS_ENDPOINT_URL` is the only local/cloud switch in the codebase.
 *
 * Note the scan reads whole file TEXT, comments included: a doc comment that spells a needle
 * out is a hit too (see `packages/config/src/aws.ts`, which describes the ban without
 * writing it). That is deliberate — a commented-out branch is a branch waiting to return.
 */

// §12.5, exact: only `src` trees of workspace packages and services. Not test files, not
// infra/, not root config. env.ts is THE sanctioned reader and is excluded by name.
const SCAN_ROOTS = ['packages', 'services'] as const;
const EXCLUDED = 'packages/config/src/env.ts';

/**
 * §12.5 mandates fragment assembly: every needle is concatenated at runtime so this file's
 * own source can never match it. It lives under `test/` — outside the scan scope — but the
 * fragments are the second layer that survives someone moving or copying the file.
 */
const NEEDLES = [
  'NODE' + '_ENV',
  'localhost' + ':4566',
  '127.0.0.1' + ':4566',
  'amazonaws' + '.com',
  'is' + 'Local',
] as const;

/** Resolved from this file, not `process.cwd()` — the vitest project cwd is not guaranteed. */
const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));

/** The `src` tree of every workspace under one root — a walk, so no glob and no `git` dep. */
function scanRoot(root: string): string[] {
  const found: string[] = [];
  // Deliberately NOT wrapped in try/catch: a missing scan root is the silent-pass failure
  // mode this file exists to avoid, so it must throw and fail the suite.
  const workspaces = readdirSync(`${repoRoot}${root}`, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name);

  for (const ws of workspaces) {
    const srcDir = `${repoRoot}${root}/${ws}/src`;
    let entries: string[];
    try {
      entries = readdirSync(srcDir, { recursive: true, encoding: 'utf8' });
    } catch {
      continue; // a workspace with no src/ tree is legitimate, not a failure
    }
    for (const entry of entries) {
      if (!entry.endsWith('.ts')) continue;
      const rel = `${root}/${ws}/src/${entry.replaceAll('\\', '/')}`;
      if (rel === EXCLUDED) continue;
      // `recursive: true` yields directories too; a directory named `*.ts` would otherwise
      // reach readFileSync and throw EISDIR instead of being reported as a hit or a miss.
      if (!statSync(`${repoRoot}${rel}`).isFile()) continue;
      found.push(rel);
    }
  }
  return found.sort();
}

/** Keyed by root so the per-root emptiness guard below cannot be satisfied by the other. */
const byRoot = new Map(SCAN_ROOTS.map((root) => [root, scanRoot(root)]));
const files = [...byRoot.values()].flat();

describe('§6.6: AWS_ENDPOINT_URL is the only local/cloud switch', () => {
  it('finds the source trees it claims to scan', () => {
    // The silent-pass failure mode, guarded PER ROOT. A single total-count assertion is
    // satisfied by packages/ alone (40 files vs services/' 2), so services/ could drop out
    // of the scan entirely and this suite would stay green.
    for (const [root, found] of byRoot) {
      expect(found.length, `${root} scanned no files`).toBeGreaterThan(0);
    }
    expect(files).toContain('packages/config/src/aws.ts');
    expect(files).toContain('services/api/src/main.ts');
    expect(files).toContain('services/outbox-publisher/src/main.ts');

    // `not.toContain` alone passes vacuously once env.ts is renamed — at which point the
    // by-name exclusion silently stops excluding the one file allowed to read process.env.
    expect(statSync(`${repoRoot}${EXCLUDED}`).isFile()).toBe(true);
    expect(files).not.toContain(EXCLUDED);
  });

  it('contains no environment-flavor branching or hardcoded endpoint in any package source', () => {
    const hits: string[] = [];
    for (const rel of files) {
      const text = readFileSync(`${repoRoot}${rel}`, 'utf8');
      for (const needle of NEEDLES) {
        if (text.includes(needle)) hits.push(`${rel}: ${needle}`);
      }
    }
    // Reported as a list so every offender is visible in one run, not one per re-run.
    expect(hits, `banned strings in package source:\n  ${hits.join('\n  ')}`).toEqual([]);
  });

  /**
   * The plan's rationale for this file is "a lint rule can be disabled inline". Nothing was
   * actually checking for that. This is the check — and because it keys on the rule NAMES,
   * it covers fence 1 (`process.env`) too, which has no needle of its own: `process.env` is
   * legitimately discussed in prose in several comments and a substring needle cannot tell a
   * mention from a read.
   */
  it('has no inline eslint-disable of either §6.6 fence', () => {
    const fenceRules = ['no-restricted-properties', 'no-restricted-syntax'];
    const hits: string[] = [];
    for (const rel of files) {
      const text = readFileSync(`${repoRoot}${rel}`, 'utf8');
      for (const line of text.split('\n')) {
        if (!line.includes('eslint-disable')) continue;
        // A bare `eslint-disable` with no rule list turns off EVERYTHING, fences included.
        const bare = !/eslint-disable(-next-line|-line)?\s+\S/.test(line);
        const named = fenceRules.filter((rule) => line.includes(rule));
        if (bare || named.length > 0) hits.push(`${rel}: ${line.trim()}`);
      }
    }
    expect(hits, `§6.6 fences disabled inline:\n  ${hits.join('\n  ')}`).toEqual([]);
  });

  /**
   * DoD 10's real invariant, and the one no lint rule covers: a package outside
   * `packages/config` doing `if (getConfig().aws.endpointUrl !== undefined)` defeats every
   * needle and every fence.
   *
   * Keyed on `endpointUrl` (the config accessor), NOT on `AWS_ENDPOINT_URL` (the env var
   * name) — the latter is legitimately named in prose, e.g. `packages/outbox/src/publisher.ts`.
   */
  it('confines local/cloud branching to packages/config', () => {
    const hits = files.filter(
      (rel) =>
        !rel.startsWith('packages/config/src/') &&
        readFileSync(`${repoRoot}${rel}`, 'utf8').includes('endpointUrl'),
    );
    expect(hits, `endpointUrl outside packages/config:\n  ${hits.join('\n  ')}`).toEqual([]);
  });
});
