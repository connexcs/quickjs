import { type QuickJSAsyncContext, type QuickJSContext, type QuickJSHandle, Scope } from 'quickjs-emscripten-core'
import { HEADERS_MARKER } from '../../adapter/fetch.js'
import { handleToNative } from '../handleToNative/handleToNative.js'
import { createSerializeBudget } from '../handleToNative/serializeBudget.js'
import { call } from '../helper.js'
import { hostPromiseHandle } from './hostPromises.js'
import { isES2015Class } from './isES2015Class.js'
import { isObject } from './isObject.js'

type Receiver = { native: object; guest: QuickJSHandle }

export const getHandle = (
	scope: Scope,
	ctx: QuickJSContext | QuickJSAsyncContext,
	name: string,
	input: unknown,
	owner?: Receiver,
): QuickJSHandle => {
	// null
	if (input === null) {
		return ctx.null
	}

	// null
	if (input === undefined) {
		return ctx.undefined
	}

	// Headers-like object - construct using sandbox's Headers class
	if (input && typeof input === 'object' && HEADERS_MARKER in input && (input as any)._headers) {
		const headersData = (input as any)._headers as Record<string, string>
		const headersJson = JSON.stringify(headersData)
		const result = ctx.evalCode(`new Headers(${headersJson})`)
		return result.unwrap()
	}

	// Array Buffer
	if (input instanceof ArrayBuffer) {
		return ctx.newArrayBuffer(input)
	}
	// Promise
	if (input instanceof Promise) {
		return hostPromiseHandle(ctx, input, (lifetime, value) => getHandle(lifetime, ctx, '', value))
	}

	switch (typeof input) {
		case 'number':
			return ctx.newNumber(input)
		case 'string':
			return ctx.newString(input)
		case 'boolean':
			return input ? ctx.true : ctx.false
		case 'bigint':
			return ctx.newBigInt(input)
		case 'symbol':
			return ctx.newSymbolFor(input)
		case 'function': {
			const constructing = isES2015Class(input)
			const method = !constructing && owner !== undefined
			const native = owner?.native
			const fn = ctx.newFunction(name, function (...args) {
				const s = new Scope()
				// One budget per guest→host call, shared by `this` and every argument. A failed
				// conversion (e.g. size budget) throws before the host function is invoked.
				const budget = createSerializeBudget(ctx)
				try {
					if (constructing && isObject(handleToNative(ctx, this, s, undefined, budget))) {
						const result = new input(...args)
						for (const [key, value] of Object.entries(result)) {
							ctx.setProp(this, key, s.manage(getHandle(s, ctx, key, value)))
						}
						return this.dup()
					}

					// Only the original guest receiver can use the live host instance. Borrowed
					// methods and detached calls retain the usual guest-to-native conversion.
					const that = method
						? ctx.dump(args[0])
							? native
							: handleToNative(ctx, args[1], s, undefined, budget)
						: handleToNative(ctx, this, s, undefined, budget)
					const params = (method ? args.slice(2) : args).map(arg => handleToNative(ctx, arg, s, undefined, budget))
					return getHandle(s, ctx, '', input.apply(that, params))
				} finally {
					s.dispose()
				}
			})
			if (!method) return fn
			// Compare identities inside the guest so the bridge never retains a QuickJS
			// handle past its scope. A concise method is non-constructible.
			return fn.consume(bridge =>
				call(
					ctx,
					'internal/expose/method.js',
					`(receiver, bridge) => {
					'use strict';
					return { invoke(...args) { return bridge(this === receiver, this, ...args) } }.invoke
				}`,
					undefined,
					owner.guest,
					bridge,
				),
			)
		}
	}
	if (typeof input === 'object' || input === null) {
		if (input instanceof Date) {
			const x = ctx.evalCode(`new Date(${input.getTime()})`)
			return x.unwrap()
		}

		// Build the prototype chain first so inherited descriptors can use the
		// instance as their receiver, including across multiple inheritance levels.
		const prototypes = new Scope()
		const chain: [object, QuickJSHandle][] = []
		const createObject = (value: object): QuickJSHandle => {
			if (Array.isArray(value)) return ctx.newArray()
			const proto = Object.getPrototypeOf(value)
			if (!proto || proto === Object.prototype || proto === Array.prototype) return ctx.newObject()
			const parent = prototypes.manage(createObject(proto))
			chain.push([proto, parent])
			return ctx.newObject(parent)
		}
		let handle: QuickJSHandle | undefined
		try {
			handle = createObject(input)
			const receiver = { native: input, guest: handle }
			for (const [proto, parent] of chain) setProperties(ctx, scope, proto, parent, receiver)
			setProperties(ctx, scope, input, handle, receiver)
			return handle
		} catch (error) {
			if (handle?.alive) handle.dispose()
			throw error
		} finally {
			prototypes.dispose()
		}
	}

	throw new Error(`unsupported data type in ${name} ${typeof input}`)
}

const setProperties = (
	ctx: QuickJSContext | QuickJSAsyncContext,
	scope: Scope,
	// biome-ignore lint/complexity/noBannedTypes: ok here
	input: object | Function,
	parent: QuickJSHandle,
	receiver: Receiver,
) => {
	const temporary = new Scope()
	const descs = temporary.manage(ctx.newObject())
	try {
		const setEntry = (key: string | number | symbol, desc: PropertyDescriptor) => {
			const entry = new Scope()
			try {
				const keyHandle = entry.manage(getHandle(scope, ctx, '', key))
				const valueHandle =
					typeof desc.value === 'undefined' ? undefined : entry.manage(getHandle(scope, ctx, '', desc.value, receiver))
				const getterHandle =
					typeof desc.get === 'undefined' ? undefined : entry.manage(getHandle(scope, ctx, '', desc.get, receiver))
				const setterHandle =
					typeof desc.set === 'undefined' ? undefined : entry.manage(getHandle(scope, ctx, '', desc.set, receiver))
				const descObj = entry.manage(ctx.newObject())
				for (const [k, v] of Object.entries(desc)) {
					const v2 =
						k === 'value'
							? valueHandle
							: k === 'get'
								? getterHandle
								: k === 'set'
									? setterHandle
									: v
										? ctx.true
										: ctx.false
					if (v2) ctx.setProp(descObj, k, v2)
				}
				ctx.setProp(descs, keyHandle, descObj)
			} finally {
				entry.dispose()
			}
		}
		const desc = Object.getOwnPropertyDescriptors(input)
		for (const [k, v] of Object.entries(desc)) setEntry(k, v)
		for (const k of Object.getOwnPropertySymbols(desc)) setEntry(k, (desc as any)[k])
		const fnHandle = temporary.manage(ctx.unwrapResult(ctx.evalCode('Object.defineProperties')))
		temporary.manage(ctx.unwrapResult(ctx.callFunction(fnHandle, ctx.undefined, parent, descs)))
	} finally {
		temporary.dispose()
	}
}

const addProp = (
	scope: Scope,
	ctx: QuickJSContext | QuickJSAsyncContext,
	parent: QuickJSHandle,
	name: string,
	value,
) => {
	const handle = scope.manage(getHandle(scope, ctx, name, value))
	ctx.setProp(parent, name, handle)
}

export const expose = (
	ctx: QuickJSContext | QuickJSAsyncContext,
	_parentScope: Scope,
	input: Record<string, unknown>,
	parent?: QuickJSHandle,
) => {
	const scope = new Scope()
	for (const [key, value] of Object.entries(input)) {
		addProp(scope, ctx, parent ?? ctx.global, key, value)
	}
	scope.dispose()
}
