import type { QuickJSAsyncContext, QuickJSContext, QuickJSHandle, Scope } from 'quickjs-emscripten-core'
import type { Serializer } from '../../../types/Serializer.js'
import type { SerializeState } from '../../../types/SerializeState.js'
import { call } from '../../helper.js'
import { chargeBudget, createSerializeBudget } from '../serializeBudget.js'

/**
 * Serializes a guest `Buffer` (or any Uint8Array-like view) to a host `Buffer`.
 *
 * Serializers are dispatched by the guest-controlled `constructor.name`, so nothing here may
 * trust what the guest reports. In particular the host must never size an allocation from a
 * guest-provided value (e.g. `{ length: 1e9 }`): the bytes are only ever copied out of a
 * genuine guest `ArrayBuffer` holding exactly the view's range, and its real length must match
 * the length that was charged. Anything that is not genuinely binary yields `undefined`, so
 * the caller falls back to generic object serialization.
 */
export const serializeBuffer: Serializer = (
	ctx: QuickJSContext | QuickJSAsyncContext,
	handle: QuickJSHandle,
	_rootScope?: Scope,
	state?: SerializeState,
) => {
	const budget = state?.budget ?? createSerializeBudget(ctx)
	let b: Buffer | undefined
	ctx
		.newFunction('', (bufferHandle, offsetHandle, lengthHandle) => {
			if (ctx.typeof(offsetHandle) !== 'number' || ctx.typeof(lengthHandle) !== 'number') return
			const offset = ctx.getNumber(offsetHandle)
			const length = ctx.getNumber(lengthHandle)
			if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0) return

			// Charge the validated length before copying anything out of the guest.
			chargeBudget(ctx, budget, length)

			// `bufferHandle` is a guest-side slice of exactly the view's range, so a small view over
			// a large backing buffer never has the whole backing store copied. The slice comes from
			// guest code and is not trusted: anything but exactly the charged length is rejected.
			ctx.getArrayBuffer(bufferHandle).consume(copy => {
				const bytes = copy.value
				if (bytes.length !== length) return
				b = Buffer.from(bytes)
			})
		})
		.consume(f => {
			call(
				ctx,
				'internal/serializer/serializeBuffer.js',
				// The brand check (the real `ArrayBuffer.prototype.byteLength` getter throws for
				// anything that is not an ArrayBuffer) keeps look-alike objects away from the host
				// call; the host re-validates everything regardless.
				`(b, fn) => {
					const buffer = b.buffer
					const getLength = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength').get
					const total = getLength.call(buffer)
					const offset = b.byteOffset, length = b.byteLength
					if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length)) return
					if (offset < 0 || length < 0 || offset + length > total) return
					const range = offset === 0 && length === total ? buffer : ArrayBuffer.prototype.slice.call(buffer, offset, offset + length)
					if (getLength.call(range) !== length) return
					fn(range, offset, length)
				}`,
				undefined,
				handle,
				f,
			).dispose()
		})
	return b
}
