import { expect, it } from 'bun:test'
import variant from '@jitl/quickjs-wasmfile-release-asyncify'
import { newQuickJSAsyncWASMModuleFromVariant, type QuickJSHandle, Scope } from 'quickjs-emscripten-core'
import { expose } from '../sandbox/expose/expose.js'

it('releases borrowed receivers and returned handles before the next host call', async () => {
	const module = await newQuickJSAsyncWASMModuleFromVariant(variant)
	const ctx = module.newContext()
	const scope = new Scope()
	const receivers: QuickJSHandle[] = []
	const returned: QuickJSHandle[] = []
	const original = ctx.newFunction
	class Counter {
		n = 41
	}
	try {
		// Observe the actual core-owned handles without duplicating them or changing ownership.
		ctx.newFunction = function (name, fn) {
			return original.call(this, name, function (...args) {
				receivers.push(this)
				const result = fn.apply(this, args)
				if (result && 'alive' in result) returned.push(result)
				return result
			})
		}
		expose(ctx, scope, { Counter, service: { inc: (n: number) => n + 1 } })
		ctx.newFunction = original

		for (let i = 0; i < 100; i++) {
			// A plain object receiver exercises the class branch even on non-constructible
			// QuickJS host functions. The returned duplicate must still work in the guest.
			const result = ctx.evalCode('service.inc(Counter.call({}).n)').unwrap()
			try {
				expect(ctx.getNumber(result)).toBe(42)
				expect(receivers).toHaveLength(2)
				expect(returned).toHaveLength(2)
				expect(receivers.every(handle => !handle.alive)).toBeTrue()
				expect(returned.every(handle => !handle.alive)).toBeTrue()
			} finally {
				result.dispose()
			}
			receivers.length = 0
			returned.length = 0
		}
	} finally {
		ctx.newFunction = original
		scope.dispose()
		ctx.dispose()
	}
})
