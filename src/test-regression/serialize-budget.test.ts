import { beforeAll, describe, expect, it } from 'bun:test'
import asyncVariant from '@jitl/quickjs-ng-wasmfile-release-asyncify'
import syncVariant from '@jitl/quickjs-ng-wasmfile-release-sync'
import { loadAsyncQuickJs } from '../loadAsyncQuickJs.js'
import { loadQuickJs } from '../loadQuickJs.js'
import type { SandboxOptions } from '../types/SandboxOptions.js'

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

/**
 * Runs `fn` while capturing any host-level unhandled rejection / uncaught exception, waits a
 * little for stragglers, and returns what was captured.
 */
const captureHostFaults = async <T>(fn: () => Promise<T>) => {
	const faults: unknown[] = []
	const onFault = (reason: unknown) => {
		faults.push(reason)
	}
	process.on('unhandledRejection', onFault)
	process.on('uncaughtException', onFault)
	let value: T
	try {
		value = await fn()
		await sleep(150)
	} finally {
		process.off('unhandledRejection', onFault)
		process.off('uncaughtException', onFault)
	}
	return { faults, value }
}

const TIMEOUT = 5000
const BUDGET_MESSAGE = /exceeds the maximum serialized size/
const baseOptions: SandboxOptions = { memoryLimit: 32 * 1024 * 1024, executionTimeout: TIMEOUT }

const expectBudgetFailure = (result: { ok: boolean; error?: { name: string; message: string } }) => {
	expect(result.ok).toBe(false)
	expect(result.error?.name).toBe('RangeError')
	expect(result.error?.message).toMatch(BUDGET_MESSAGE)
	expect(result.error?.message).toContain('maxSerializedSize')
}

const rssMb = () => process.memoryUsage().rss / 1024 / 1024

describe('serialize budget - sync', () => {
	let loaded: ReturnType<typeof loadQuickJs> | undefined
	const run = async (code: string, options: SandboxOptions = {}) => {
		loaded ??= loadQuickJs(syncVariant)
		const { runSandboxed } = await loaded
		return runSandboxed(async ({ evalCode }) => evalCode(code), { ...baseOptions, ...options })
	}

	beforeAll(async () => {
		loaded = loadQuickJs(syncVariant)
		await loaded
	})

	describe('amplification via repeated references', () => {
		it('rejects Array(N).fill(bigString) quickly without allocating a lot of host memory', async () => {
			const before = rssMb()
			const started = Date.now()
			const { faults, value: result } = await captureHostFaults(() =>
				// A fixed limit keeps the memory bound independent of the default.
				run(`export default Array(1500).fill('x'.repeat(200000))`, { maxSerializedSize: 16 * 1024 * 1024 }),
			)
			const elapsed = Date.now() - started
			const growth = rssMb() - before
			expectBudgetFailure(result as any)
			expect(elapsed).toBeLessThan(2500)
			expect(growth).toBeLessThan(150)
			expect(faults).toEqual([])
		})

		it('rejects a large Buffer referenced many times', async () => {
			const result = await run(`
				const b = Buffer.alloc(1024 * 1024, 1)
				export default Array(100).fill(b)
			`)
			expectBudgetFailure(result as any)
		})

		it('rejects a large ArrayBuffer referenced many times', async () => {
			const result = await run(`
				const b = new ArrayBuffer(1024 * 1024)
				export default Array(100).fill(b)
			`)
			expectBudgetFailure(result as any)
		})
	})

	describe('huge array lengths', () => {
		it('rejects new Array(2**32-1)', async () => {
			const result = await run('export default new Array(2 ** 32 - 1)')
			expectBudgetFailure(result as any)
		})

		it('rejects a sparse array with length 1e9', async () => {
			const result = await run('const a = []; a.length = 1e9; export default a')
			expectBudgetFailure(result as any)
		})
	})

	describe('endless forEach loops', () => {
		// The number of round trips an endless loop gets is proportional to the limit, so these run
		// under a fixed 16 MiB limit to keep the time bound independent of the default.
		const loopBudget = async (code: string) => {
			const started = Date.now()
			const { faults, value: result } = await captureHostFaults(() =>
				run(code, { maxSerializedSize: 16 * 1024 * 1024 }),
			)
			const elapsed = Date.now() - started
			expectBudgetFailure(result as any)
			expect(elapsed).toBeLessThan(TIMEOUT / 2)
			expect(faults).toEqual([])
		}

		it('terminates a patched Map.prototype.forEach with a look-alike', async () => {
			await loopBudget(`
				Map.prototype.forEach = function (fn) { let i = 0; for (;;) fn('v', 'k' + i++) }
				export default { constructor: { name: 'Map' } }
			`)
		})

		it('terminates a patched Map.prototype.forEach with a real Map', async () => {
			await loopBudget(`
				Map.prototype.forEach = function (fn) { let i = 0; for (;;) fn('k' + i++, 'v') }
				export default new Map([[1, 2]])
			`)
		})

		it('terminates a patched Set.prototype.forEach with a look-alike', async () => {
			await loopBudget(`
				Set.prototype.forEach = function (fn) { let i = 0; for (;;) fn('v' + i++) }
				export default { constructor: { name: 'Set' } }
			`)
		})

		it('terminates a patched Set.prototype.forEach with a real Set', async () => {
			await loopBudget(`
				Set.prototype.forEach = function (fn) { let i = 0; for (;;) fn('v' + i++) }
				export default new Set([1])
			`)
		})

		it('terminates a Headers look-alike with an endless forEach', async () => {
			await loopBudget(`
				const big = 'v'.repeat(1000)
				export default { constructor: { name: 'Headers' }, forEach(fn) { let i = 0; for (;;) fn(big, 'n' + i++) } }
			`)
		})

		it('terminates a URLSearchParams look-alike with an endless forEach', async () => {
			await loopBudget(`
				const big = 'v'.repeat(1000)
				export default { constructor: { name: 'URLSearchParams' }, forEach(fn) { let i = 0; for (;;) fn(big, 'n' + i++) } }
			`)
		})
	})

	describe('guest to host arguments', () => {
		it('never calls the host function for an over-budget argument and the guest can catch the error', async () => {
			let calls = 0
			const { faults, value: result } = await captureHostFaults(() =>
				run(
					`let caught
					try { env.fn(Array(1500).fill('x'.repeat(200000))) } catch (e) { caught = { name: e.name, message: e.message } }
					export default caught`,
					{
						env: {
							fn: () => {
								calls++
							},
						},
					},
				),
			)
			expect(result.ok).toBe(true)
			const caught = (result as any).data
			expect(caught.message).toMatch(BUDGET_MESSAGE)
			expect(calls).toBe(0)
			expect(faults).toEqual([])
		})

		it('charges a top-level over-budget string argument and leaves no stale error behind', async () => {
			let calls = 0
			const result = await run(
				`let caught
				try { env.fn('x'.repeat(36 * 1024 * 1024)) } catch (e) { caught = e.message }
				// an unrelated, ordinary host failure must not be reported as the stale budget error
				let other
				try { env.boom() } catch (e) { other = e.message }
				export default { caught, other }`,
				{
					memoryLimit: 128 * 1024 * 1024,
					env: {
						fn: () => {
							calls++
						},
						boom: () => {
							throw new Error('plain host failure')
						},
					},
				},
			)
			expect(result.ok).toBe(true)
			const data = (result as any).data
			expect(data.caught).toMatch(BUDGET_MESSAGE)
			expect(data.other).toContain('plain host failure')
			expect(data.other).not.toMatch(BUDGET_MESSAGE)
			expect(calls).toBe(0)
		})

		it('charges all arguments of one call together', async () => {
			let calls = 0
			const result = await run(
				`const big = 'x'.repeat(200000)
				let caught
				try { env.fn(...Array(200).fill(big)) } catch (e) { caught = e.message }
				export default caught`,
				{
					env: {
						fn: () => {
							calls++
						},
					},
				},
			)
			expect(result.ok).toBe(true)
			expect((result as any).data).toMatch(BUDGET_MESSAGE)
			expect(calls).toBe(0)
		})

		it('does not share the budget between separate calls', async () => {
			let calls = 0
			const result = await run(
				`const big = 'x'.repeat(200000)
				for (let i = 0; i < 100; i++) env.fn(big)
				export default 'done'`,
				{
					env: {
						fn: () => {
							calls++
						},
					},
				},
			)
			expect(result.ok).toBe(true)
			expect(calls).toBe(100)
		})
	})

	describe('configurable limit', () => {
		const mbString = `export default 'x'.repeat(3 * 1024 * 1024)`

		it('rejects a modest result under a small limit', async () => {
			const result = await run(mbString, { memoryLimit: 64 * 1024 * 1024, maxSerializedSize: 1024 * 1024 })
			expectBudgetFailure(result as any)
			expect((result as any).error.message).toContain(`${1024 * 1024} bytes`)
		})

		it('accepts the same result under a larger limit', async () => {
			const result = await run(mbString, { memoryLimit: 64 * 1024 * 1024, maxSerializedSize: 64 * 1024 * 1024 })
			expect(result.ok).toBe(true)
			expect((result as any).data.length).toBe(3 * 1024 * 1024)
		})

		it('disables the check with 0', async () => {
			const result = await run(
				`export default ['x'.repeat(200000), 'y'.repeat(200000)].concat(Array(200).fill('z'.repeat(200000)))`,
				{ memoryLimit: 64 * 1024 * 1024, maxSerializedSize: 0 },
			)
			expect(result.ok).toBe(true)
			expect((result as any).data.length).toBe(202)
		})

		it('keeps the default limit for an invalid value instead of disabling it', async () => {
			for (const maxSerializedSize of [-1, Number.NaN]) {
				const result = await run(
					`export default ['x'.repeat(200000), 'y'.repeat(200000)].concat(Array(200).fill('z'.repeat(200000)))`,
					{ memoryLimit: 64 * 1024 * 1024, maxSerializedSize },
				)
				expectBudgetFailure(result as any)
			}
		})

		it('charges a symbol description', async () => {
			const code = `export default Symbol('x'.repeat(2 * 1024 * 1024))`
			const rejected = await run(code, { memoryLimit: 64 * 1024 * 1024, maxSerializedSize: 1024 * 1024 })
			expectBudgetFailure(rejected as any)
			const accepted = await run(code, { memoryLimit: 64 * 1024 * 1024 })
			expect(accepted.ok).toBe(true)
			expect((accepted as any).data.description.length).toBe(2 * 1024 * 1024)
		})

		it('charges a small Buffer view over a large backing buffer by the view only', async () => {
			const result = await run(
				`const backing = new ArrayBuffer(8 * 1024 * 1024)
				new Uint8Array(backing)[5] = 42
				// A Buffer-named Uint8Array view, as the serializer dispatches on the constructor name.
				class Buffer extends Uint8Array {}
				export default new Buffer(backing, 5, 3)`,
				{ memoryLimit: 64 * 1024 * 1024, maxSerializedSize: 1024 },
			)
			expect(result.ok).toBe(true)
			expect(Array.from((result as any).data)).toEqual([42, 0, 0])
		})

		it('does not copy oversized type metadata or error fields past the limit', async () => {
			const options = { memoryLimit: 64 * 1024 * 1024, maxSerializedSize: 64 * 1024 }
			const big = `'x'.repeat(4 * 1024 * 1024)`
			// A long constructor name or toStringTag is ignored: the value converts as a plain object.
			const named = await run(`export default { a: 1, constructor: { name: ${big} } }`, options)
			expectBudgetFailure(named as any)
			const tagged = await run(`export default { a: 1, [Symbol.toStringTag]: ${big} + 'Error' }`, options)
			expectBudgetFailure(tagged as any)
			// An error look-alike whose message is over the limit is rejected, not copied.
			const err = await run(`export default { name: 'E', message: ${big}, stack: 's' }`, options)
			expectBudgetFailure(err as any)
			const ok = await run(`export default { name: 'E', message: 'small', stack: 's' }`, options)
			expect(ok.ok).toBe(true)
			expect((ok as any).data.message).toBe('small')
		})

		it('does not trust a patched ArrayBuffer byteLength getter', async () => {
			const result = await run(
				`Object.defineProperty(ArrayBuffer.prototype, 'byteLength', { get() { return 1 }, configurable: true })
				export default new ArrayBuffer(4 * 1024 * 1024)`,
				{ memoryLimit: 64 * 1024 * 1024, maxSerializedSize: 64 * 1024 },
			)
			expectBudgetFailure(result as any)
		})

		it('charges a non-string stack of an error look-alike like any other value', async () => {
			const result = await run(
				`export default { name: 'E', message: 'm', stack: Array(100000).fill('x'.repeat(100)) }`,
				{ memoryLimit: 64 * 1024 * 1024, maxSerializedSize: 64 * 1024 },
			)
			expectBudgetFailure(result as any)
		})

		it('charges a BigInt by its size', async () => {
			const options = { memoryLimit: 64 * 1024 * 1024, maxSerializedSize: 64 * 1024 }
			expectBudgetFailure((await run('export default 1n << 4000000n', options)) as any)
			const small = await run('export default [123n, -(1n << 200n)]', options)
			expect(small.ok).toBe(true)
			expect((small as any).data).toEqual([123n, -(1n << 200n)])
		})

		it('never copies the bytes when a patched byteLength getter returns NaN or a non-number', async () => {
			const result = await run(
				`Object.defineProperty(ArrayBuffer.prototype, 'byteLength', { get() { return NaN }, configurable: true })
				export default new ArrayBuffer(4 * 1024 * 1024)`,
				{ memoryLimit: 64 * 1024 * 1024, maxSerializedSize: 64 * 1024 },
			)
			// Not recognised as an ArrayBuffer, so it converts as a plain (empty) object.
			expect(result.ok).toBe(true)
			expect((result as any).data instanceof Uint8Array).toBe(false)
			expect(Object.keys((result as any).data)).toEqual([])

			// A non-number (here a large string) is never handed to the host either.
			const stringy = await run(
				`Object.defineProperty(ArrayBuffer.prototype, 'byteLength', { get() { return 'x'.repeat(4 * 1024 * 1024) }, configurable: true })
				export default new ArrayBuffer(16)`,
				{ memoryLimit: 64 * 1024 * 1024, maxSerializedSize: 64 * 1024 },
			)
			expect(stringy.ok).toBe(true)
			expect((stringy as any).data instanceof Uint8Array).toBe(false)
		})

		it('fails the conversion even when a patched forEach swallows the budget error', async () => {
			const failed = await run(
				`Map.prototype.forEach = function (fn) {
					const big = 'x'.repeat(100000)
					for (let i = 0; i < 50; i++) { try { fn(big, 'k' + i) } catch {} }
				}
				export default new Map([[1, 2]])`,
				{ memoryLimit: 64 * 1024 * 1024, maxSerializedSize: 64 * 1024 },
			)
			expectBudgetFailure(failed as any)
			// No stale error is left behind for a later, unrelated host failure.
			const later = await run(
				`let other
				try { env.boom() } catch (e) { other = e.message }
				export default other`,
				{
					env: {
						boom: () => {
							throw new Error('plain host failure')
						},
					},
				},
			)
			expect(later.ok).toBe(true)
			expect((later as any).data).toContain('plain host failure')
		})

		it('rejects the 0-vs-default payload under the default limit', async () => {
			const result = await run(
				`export default ['x'.repeat(200000), 'y'.repeat(200000)].concat(Array(200).fill('z'.repeat(200000)))`,
				{ memoryLimit: 64 * 1024 * 1024 },
			)
			expectBudgetFailure(result as any)
		})
	})

	describe('default limit accepts legitimate payloads', () => {
		it('accepts a ~4 MB string', async () => {
			const result = await run(`export default 'x'.repeat(4 * 1024 * 1024)`, { memoryLimit: 64 * 1024 * 1024 })
			expect(result.ok).toBe(true)
			expect((result as any).data.length).toBe(4 * 1024 * 1024)
		})

		it('accepts an array of 50,000 small objects', async () => {
			const result = await run(`export default Array.from({ length: 50000 }, (_, i) => ({ id: i, name: 'n' + i }))`, {
				memoryLimit: 128 * 1024 * 1024,
				executionTimeout: 120000,
			})
			expect(result.ok).toBe(true)
			expect((result as any).data.length).toBe(50000)
			expect((result as any).data[49999]).toEqual({ id: 49999, name: 'n49999' })
		}, 150000)
	})

	describe('default limit accepts results that worked before the limit existed', () => {
		it('accepts a 9M-character string', async () => {
			const result = await run(`export default 'x'.repeat(9_000_000)`, { memoryLimit: 64 * 1024 * 1024 })
			expect(result.ok).toBe(true)
			expect((result as any).data.length).toBe(9_000_000)
		})

		it('accepts an array of 300,000 numbers', async () => {
			const result = await run('export default Array.from({ length: 300000 }, (_, i) => i)', {
				memoryLimit: 64 * 1024 * 1024,
				executionTimeout: 30000,
			})
			expect(result.ok).toBe(true)
			expect((result as any).data.length).toBe(300000)
		}, 30000)

		it('accepts 25,000 rows of 8 columns', async () => {
			const result = await run(
				`export default Array.from({ length: 25000 }, (_, i) => ({ a: i, b: 'row' + i, c: i * 2, d: true, e: 'x', f: i, g: 'y', h: null }))`,
				{ memoryLimit: 128 * 1024 * 1024, executionTimeout: 30000 },
			)
			expect(result.ok).toBe(true)
			expect((result as any).data.length).toBe(25000)
		}, 30000)
	})

	describe('recovery', () => {
		it('keeps working after a budget failure on the same loader', async () => {
			const failed = await run(`export default Array(1500).fill('x'.repeat(200000))`)
			expectBudgetFailure(failed as any)
			const failedLength = await run('export default new Array(2 ** 32 - 1)')
			expectBudgetFailure(failedLength as any)
			const ok = await run(`export default { a: [1, 2, 3], s: 'fine' }`)
			expect(ok.ok).toBe(true)
			expect((ok as any).data).toEqual({ a: [1, 2, 3], s: 'fine' })
		})

		it('keeps working after an endless-loop failure', async () => {
			const failed = await run(
				`
				Map.prototype.forEach = function (fn) { let i = 0; for (;;) fn('k' + i++, 'v') }
				export default new Map([[1, 2]])
			`,
				{ maxSerializedSize: 16 * 1024 * 1024 },
			)
			expectBudgetFailure(failed as any)
			const ok = await run('export default new Map([[1, 2]])')
			expect(ok.ok).toBe(true)
			expect((ok as any).data).toEqual(new Map([[1, 2]]))
		})
	})
})

describe('serialize budget - async', () => {
	let loaded: ReturnType<typeof loadAsyncQuickJs> | undefined
	const run = async (code: string, options: SandboxOptions = {}) => {
		loaded ??= loadAsyncQuickJs(asyncVariant)
		const { runSandboxed } = await loaded
		return runSandboxed(async ({ evalCode }) => evalCode(code), { ...baseOptions, ...options })
	}

	it('rejects Array(N).fill(bigString) quickly without allocating a lot of host memory', async () => {
		await run('export default 1') // warm up the module before measuring
		const before = rssMb()
		const started = Date.now()
		const { faults, value: result } = await captureHostFaults(() =>
			// A fixed limit keeps the memory bound independent of the default.
			run(`export default Array(1500).fill('x'.repeat(200000))`, { maxSerializedSize: 16 * 1024 * 1024 }),
		)
		expectBudgetFailure(result as any)
		expect(Date.now() - started).toBeLessThan(2500)
		expect(rssMb() - before).toBeLessThan(150)
		expect(faults).toEqual([])
	})

	it('rejects over-budget arguments, never calls the host function and charges arguments together', async () => {
		let calls = 0
		const { faults, value: result } = await captureHostFaults(() =>
			run(
				`const big = 'x'.repeat(200000)
				let a, b
				try { env.fn(Array(1500).fill(big)) } catch (e) { a = e.message }
				try { env.fn(...Array(200).fill(big)) } catch (e) { b = e.message }
				export default { a, b }`,
				{
					env: {
						fn: () => {
							calls++
						},
					},
				},
			),
		)
		expect(result.ok).toBe(true)
		expect((result as any).data.a).toMatch(BUDGET_MESSAGE)
		expect((result as any).data.b).toMatch(BUDGET_MESSAGE)
		expect(calls).toBe(0)
		expect(faults).toEqual([])
	})

	it('keeps working after a budget failure', async () => {
		const failed = await run('export default new Array(2 ** 32 - 1)')
		expectBudgetFailure(failed as any)
		const ok = await run('export default { a: [1, 2, 3] }')
		expect(ok.ok).toBe(true)
		expect((ok as any).data).toEqual({ a: [1, 2, 3] })
	})
})
