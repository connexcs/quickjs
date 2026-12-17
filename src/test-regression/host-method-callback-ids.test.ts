import { describe, expect, it } from 'bun:test'
import variant from '@jitl/quickjs-wasmfile-release-asyncify'
import { loadAsyncQuickJs } from '../loadAsyncQuickJs.js'
import type { OkResponse } from '../types/OkResponse.js'

// QuickJS 0.31 hands out callback ids from a signed 16-bit counter and never reuses them.
// Calling a host method must not register new callbacks, or a long-running sandbox that
// polls the host (e.g. a 100 ms event loop) runs out of ids within a minute or two.
const callbackIds = (ctx: unknown) => (ctx as { fnNextId: number }).fnNextId

describe('bugfix - host method calls register no callbacks', () => {
	it('calls a method on an exposed object without consuming callback ids', async () => {
		const { runSandboxed } = await loadAsyncQuickJs(variant)
		const methods = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`method${i}`, () => i]))
		const service = { ...methods, poll: () => [] }

		const used = await runSandboxed(
			async ({ ctx, evalCode }) => {
				const before = callbackIds(ctx)
				const result = await evalCode('for (let i = 0; i < 1000; i++) env.service.poll("events"); export default true')
				expect(result.ok).toBeTrue()
				return callbackIds(ctx) - before
			},
			{ env: { service } },
		)

		// evalCode installs a few globals of its own; before this fix 1000 calls used ~22,000 ids.
		expect(used).toBeLessThan(50)
	})

	it('runs host methods and accessors against the live host object', async () => {
		const { runSandboxed } = await loadAsyncQuickJs(variant)
		const counter = {
			n: 41,
			inc() {
				this.n += 1
				return this.n
			},
			get double() {
				return this.n * 2
			},
		}

		const result = await runSandboxed(
			async ({ evalCode }) => evalCode('const a = env.counter.inc(); export default [a, env.counter.double]'),
			{ env: { counter } },
		)

		expect(result.ok).toBeTrue()
		expect((result as OkResponse).data).toEqual([42, 84])
		expect(counter.n).toBe(42)
	})
})
