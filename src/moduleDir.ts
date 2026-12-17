import { fileURLToPath } from 'node:url'

/**
 * Directory of the compiled package's source files (`dist/esm` in the ESM build), used to locate
 * bundled assets such as `modules/build/test-lib.js`. ESM has no `__dirname`; the CommonJS build
 * uses `moduleDir-cjs.cts` instead (tshy dialect polyfill).
 */
// tshy also type-checks this file for the CommonJS build, where `import.meta` is not allowed, and an
// `@ts-expect-error` would fail the ESM type check, where it is.
// biome-ignore lint/suspicious/noTsIgnore: required by the tshy dialect polyfill pattern
// @ts-ignore
export const moduleDir = fileURLToPath(new URL('.', import.meta.url))
