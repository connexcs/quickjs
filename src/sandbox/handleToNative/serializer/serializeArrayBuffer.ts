import type { QuickJSAsyncContext, QuickJSContext, QuickJSHandle, Scope } from 'quickjs-emscripten-core'
import type { Serializer } from '../../../types/Serializer.js'
import type { SerializeState } from '../../../types/SerializeState.js'
import { call } from '../../helper.js'
import { chargeBudget, createSerializeBudget } from '../serializeBudget.js'

export const serializeArrayBuffer: Serializer = (
	ctx: QuickJSContext | QuickJSAsyncContext,
	handle: QuickJSHandle,
	_rootScope?: Scope,
	state?: SerializeState,
) => {
	// Dispatch is by guest-controlled `constructor.name`; make sure this really is an
	// ArrayBuffer before asking QuickJS for its bytes (which would leave a pending exception in
	// the guest for look-alikes). A look-alike falls through to generic object serialization.
	const byteLength = call(
		ctx,
		'internal/serializer/isArrayBuffer.js',
		`(b) => {
			try {
				// The getter is guest-patchable: only ever hand a number to the host.
				const n = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength').get.call(b)
				return typeof n === 'number' ? n : -1
			} catch {
				return -1
			}
		}`,
		undefined,
		handle,
	).consume(r => ctx.dump(r))
	if (typeof byteLength !== 'number' || !Number.isSafeInteger(byteLength) || byteLength < 0) return undefined

	// Charge the bytes we are about to keep before copying them out of the guest.
	const budget = state?.budget ?? createSerializeBudget(ctx)
	chargeBudget(ctx, budget, byteLength)

	return ctx.getArrayBuffer(handle).consume(b => {
		// The length above came from a guest-patchable getter. Charge whatever the real buffer
		// holds beyond it before the bytes are copied into a host array.
		if (b.value.length > byteLength) chargeBudget(ctx, budget, b.value.length - byteLength)
		return Uint8Array.from(b.value)
	})
}
