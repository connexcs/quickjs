import { describe, expect, it, setDefaultTimeout } from 'bun:test'
import * as nodeFs from 'node:fs'
import ng from '@jitl/quickjs-ng-wasmfile-release-asyncify'
import sync from '@jitl/quickjs-ng-wasmfile-release-sync'
import { memfs, Volume } from 'memfs'
import { newQuickJSWASMModuleFromVariant, type QuickJSHandle } from 'quickjs-emscripten-core'
import { loadAsyncQuickJs } from '../loadAsyncQuickJs.js'
import { loadQuickJs } from '../loadQuickJs.js'
import { call } from '../sandbox/helper.js'
import { setupFileSystem } from '../sandbox/setupFileSystem.js'

// Fixes ported from upstream (sebastianwessel/quickjs #105), each reproduced against this fork first.

setDefaultTimeout(20000)

const loaders = [
	{ name: 'sync', load: () => loadQuickJs(sync) },
	{ name: 'async', load: () => loadAsyncQuickJs(ng) },
]

/** Fails the test instead of hanging the runner when a run never settles. */
const withDeadline = <T>(promise: Promise<T>, ms = 5000): Promise<T> =>
	Promise.race([
		promise,
		new Promise<T>((_resolve, reject) => setTimeout(() => reject(new Error(`did not settle within ${ms} ms`)), ms)),
	])

describe.each(loaders)('upstream fixes ($name)', ({ load }) => {
	it('node:querystring can be imported and decodes "+" as a space', async () => {
		const { runSandboxed } = await load()
		const result = await runSandboxed(({ evalCode }) =>
			evalCode(`
				import qs from 'node:querystring'
				export default { parsed: qs.parse('a=1+2&b=x%20y&b=z'), str: qs.stringify({ a: 'b c' }) }
			`),
		)
		expect(result).toEqual({ ok: true, data: { parsed: { a: '1 2', b: ['x y', 'z'] }, str: 'a=b%20c' } })
	})

	it('accepts a memfs file system as mountFs instead of hanging', async () => {
		const { runSandboxed } = await load()
		const { fs } = memfs({ src: { 'value.js': 'export default 42' } }, '/')
		const result = await withDeadline(
			runSandboxed(({ evalCode }) => evalCode(`import value from './value.js'; export default value + 1`), {
				mountFs: fs,
			}),
		)
		expect(result).toEqual({ ok: true, data: 43 })
	})

	it('accepts a memfs Volume as mountFs, keeping built-in modules', async () => {
		const { runSandboxed } = await load()
		const vol = Volume.fromJSON({ '/src/value.js': 'export default 42', '/notes/a.txt': 'hello' })
		const result = await withDeadline(
			runSandboxed(
				({ evalCode }) =>
					evalCode(`
						import { readFileSync } from 'node:fs'
						import { Buffer } from 'node:buffer'
						import value from './value.js'
						export default { value, text: readFileSync('/notes/a.txt', 'utf8'), buffer: typeof Buffer.from }
					`),
				{ mountFs: vol, allowFs: true },
			),
		)
		expect(result).toEqual({ ok: true, data: { value: 42, text: 'hello', buffer: 'function' } })
	})

	it('rejects a file system that is not memfs, such as the host node:fs', async () => {
		const { runSandboxed } = await load()
		await expect(
			runSandboxed(({ evalCode }) => evalCode('export default 1'), { mountFs: nodeFs as any }),
		).rejects.toThrow('mountFs must be directory JSON or a memfs file system')
	})

	it('still accepts directory JSON as mountFs', async () => {
		const { runSandboxed } = await load()
		const result = await runSandboxed(
			({ evalCode }) => evalCode(`import value from './value.js'; export default value + 1`),
			{ mountFs: { src: { 'value.js': 'export default 1' } } },
		)
		expect(result).toEqual({ ok: true, data: 2 })
	})
})

// The counting lives in the bundled test library, so the sync loader covers it. Repeated async runs
// with enableTestUtils hang on main independently of this change (the third run in one process never
// settles), so they are not exercised here.
describe('test utils results', () => {
	const load = () => loadQuickJs(sync)

	it('test utils count tests, nested suites and hook failures correctly', async () => {
		const { runSandboxed } = await load()
		const result = await runSandboxed(
			({ evalCode }) =>
				evalCode(`
					import 'test'
					it('root passes', () => {})
					describe('outer', () => {
						it('outer passes', () => {})
						it('outer fails', () => { throw new Error('boom') })
						describe('inner', () => {
							it('inner passes', () => {})
						})
					})
					describe('hooked', () => {
						beforeEach(() => { throw new Error('hook') })
						it('runs despite the hook', () => {})
					})
					export default await runTests()
				`),
			{ enableTestUtils: true },
		)
		if (!result.ok) throw new Error(JSON.stringify(result.error))
		const report = result.data as any

		expect(report.totalTests).toBe(5)
		expect(report.passedTests).toBe(4)
		expect(report.failedTests).toBe(1)
		// outer, outer > inner, hooked
		expect(report.totalSuites).toBe(3)
		// inner passes; outer has a failing test; hooked has a failing hook
		expect(report.passedSuites).toBe(1)
		expect(report.failedSuites).toBe(2)
		expect(report.passed).toBe(false)

		const [outer, hooked] = report.suites
		expect(outer).toMatchObject({ passed: false, totalTests: 3, passedTests: 2, failedTests: 1, totalSuites: 1 })
		expect(outer.suites[0]).toMatchObject({ passed: true, totalTests: 1, passedTests: 1 })
		expect(hooked).toMatchObject({ passed: false, totalTests: 1, passedTests: 1, failedTests: 0 })
	})

	it('test utils report success when every test and hook passes', async () => {
		const { runSandboxed } = await load()
		const result = await runSandboxed(
			({ evalCode }) =>
				evalCode(`
					import 'test'
					describe('a', () => { it('x', () => {}); describe('b', () => { it('y', () => {}) }) })
					export default await runTests()
				`),
			{ enableTestUtils: true },
		)
		expect(result).toMatchObject({
			ok: true,
			data: { passed: true, totalTests: 2, passedTests: 2, failedTests: 0, totalSuites: 2, passedSuites: 2 },
		})
	})
})

describe('serialization call helper', () => {
	it('disposes the evaluated function handle when the call throws', async () => {
		const module = await newQuickJSWASMModuleFromVariant(sync)
		const ctx = module.newContext()
		try {
			const evaluated: QuickJSHandle[] = []
			const evalCode = ctx.evalCode.bind(ctx)
			ctx.evalCode = ((...args: Parameters<typeof ctx.evalCode>) => {
				const result = evalCode(...args)
				if (!result.error) evaluated.push(result.value)
				return result
			}) as typeof ctx.evalCode

			expect(() => call(ctx, 'throws.js', '() => { throw new Error("guest") }', undefined)).toThrow()
			expect(evaluated).toHaveLength(1)
			expect(evaluated[0].alive).toBe(false)
		} finally {
			ctx.dispose()
		}
	})
})

describe('setupFileSystem', () => {
	it('copies a mounted memfs file system, binary files included, without touching it', () => {
		const { fs: mounted } = memfs({ src: { 'a.js': 'export default 1' }, empty: {} }, '/')
		mounted.writeFileSync('/data.bin', Buffer.from([0, 255, 128]))

		const fs = setupFileSystem({ mountFs: mounted })
		expect([...(fs.readFileSync('/data.bin') as Buffer)]).toEqual([0, 255, 128])
		expect(fs.readFileSync('/src/a.js', 'utf8')).toBe('export default 1')
		expect(fs.statSync('/empty').isDirectory()).toBe(true)
		expect(fs.existsSync('/node_modules/buffer/index.js')).toBe(true)

		// A snapshot: the sandbox file system is separate from the mounted one.
		fs.writeFileSync('/src/b.js', 'new')
		expect(mounted.existsSync('/src/b.js')).toBe(false)
		expect(mounted.existsSync('/node_modules')).toBe(false)
	})
})
