import { type BuildOptions, buildConfig, type Config, ConfigError, realEnv } from './env.ts';

let current: Config | undefined;
// Retained so callers that cannot read process.env — test-support's src/** is lint-banned
// from it — can override a single variable without reconstructing the whole environment.
let lastSource: NodeJS.ProcessEnv | undefined;
// The in-flight promise is memoized so two concurrent initConfig calls cannot both read the
// environment and race to install different Configs.
let pending: Promise<Config> | undefined;
// A build that was in flight when clearConfig() ran belongs to a superseded generation and
// must not install its result. Without this, a resetConfig(NEW) that overlaps an
// initConfig(OLD) resolves with NEW while getConfig() keeps returning OLD forever — the
// §12.14 silent-non-take, in the mechanism meant to prevent it.
let generation = 0;

/** Once, at process start. A second call returns the memoized instance. */
export async function initConfig(source?: NodeJS.ProcessEnv, options?: BuildOptions): Promise<Config> {
  if (current !== undefined) return current;
  if (pending === undefined) {
    const g = generation;
    const resolved = source ?? realEnv();
    pending = buildConfig(resolved, options).then((c) => {
      // Recorded only on success and only for the generation that installs: a failed boot
      // must not leave a poisoned source behind for the next override to inherit.
      if (g === generation) {
        current = c;
        lastSource = { ...resolved };
      }
      return c;
    });
  }
  const p = pending;
  try {
    return await p;
  } catch (e) {
    // A failed boot must not poison the memo — resetConfig with a corrected env has to
    // work. Only the caller that still owns the slot clears it; otherwise a late rejection
    // handler would clobber a newer, valid in-flight build.
    if (pending === p) pending = undefined;
    throw e;
  }
}

export function getConfig(): Config {
  if (current === undefined) {
    throw new ConfigError('getConfig() called before initConfig() completed');
  }
  return current;
}

/**
 * The environment the current Config was built from, or the real environment when the
 * process is uninitialized.
 *
 * INTERNAL. Never exported from the package index: it is a full copy of the environment,
 * including AUTH_JWT_SECRET and DATABASE_URL's credentials, and ESLint's `process.env` ban
 * only matches the member expression — a public `configSource()` would be a lint-clean,
 * grep-clean bypass of the §6.6 fence for every package in the repo.
 */
export function configSource(): NodeJS.ProcessEnv {
  return { ...(lastSource ?? realEnv()) };
}

export function clearConfig(): void {
  current = undefined;
  pending = undefined;
  lastSource = undefined;
  generation += 1;
}
