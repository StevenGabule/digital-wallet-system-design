import { type BuildOptions, buildConfig, type Config, ConfigError, realEnv } from './env.ts';

let current: Config | undefined;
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
    pending = buildConfig(source ?? realEnv(), options).then((c) => {
      if (g === generation) current = c;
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

export function clearConfig(): void {
  current = undefined;
  pending = undefined;
  generation += 1;
}
