/**
 * `@app/test-support` — dev-only. ESLint fences it to `*.test.ts`, `**​/test/**` and
 * `infra/**`; nothing under a package's `src/` may import it.
 *
 * It grows alongside each section. Section 03 contributes the sanctioned reset entry point.
 */
export { disposeConfig, resetConfig } from '@app/config';
