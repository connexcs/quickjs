import type { QuickJSAsyncContext, QuickJSContext } from 'quickjs-emscripten-core'
import { SERIALIZE_ERROR, stashSerializeError } from '../helper.js'

type Context = QuickJSContext | QuickJSAsyncContext

/**
 * Default maximum number of (estimated) bytes one guest→host conversion may produce.
 */
export const DEFAULT_MAX_SERIALIZED_SIZE = 64 * 1024 * 1024

/**
 * Estimated host cost of every converted value (object header, slot, …). Deliberately generous:
 * it also bounds the number of guest→host round trips one conversion can make, which is what
 * stops a guest-controlled endless iteration (a patched `forEach`), so lowering it weakens that.
 */
export const NODE_COST = 64
/** Estimated host cost per string character (UTF-16). */
export const STRING_CHAR_COST = 2
/** Estimated host cost per array slot. */
export const ARRAY_SLOT_COST = 8

const limits = new WeakMap<object, number>()

/**
 * Configure the serialization limit of a context.
 * `0` and `Infinity` disable the limit. `undefined` and anything that is not a usable limit
 * (`NaN`, a negative number, a non-number) select the default, so a malformed configuration
 * can never switch the limit off by accident.
 */
export const setSerializeLimit = (ctx: Context, limit: number | undefined) => {
	if (limit === 0 || limit === Number.POSITIVE_INFINITY) {
		limits.set(ctx, Number.POSITIVE_INFINITY)
	} else if (typeof limit === 'number' && limit > 0) {
		limits.set(ctx, limit)
	} else {
		limits.set(ctx, DEFAULT_MAX_SERIALIZED_SIZE)
	}
}

export type SerializeBudget = {
	remaining: number
	limit: number
	exceeded: boolean
	/** The error thrown when the budget was first exceeded. */
	error?: RangeError
}

/**
 * Create a fresh budget for one conversion (one evalCode result, or one guest→host call).
 */
export const createSerializeBudget = (ctx: Context): SerializeBudget => {
	const limit = limits.get(ctx) ?? DEFAULT_MAX_SERIALIZED_SIZE
	return { remaining: limit, limit, exceeded: false }
}

/** True when the limit is disabled, so callers can skip work that only feeds a charge. */
export const isUnlimited = (budget: SerializeBudget) => budget.limit === Number.POSITIVE_INFINITY

/**
 * Subtract `bytes` from the budget; throws a tagged, stashed `RangeError` once it is exhausted
 * (and on every later charge, so a swallowed failure cannot be resumed).
 */
export const chargeBudget = (ctx: Context, budget: SerializeBudget, bytes: number) => {
	if (budget.limit === Number.POSITIVE_INFINITY) return
	// A charge derived from a guest-reported value may be NaN or negative; either would corrupt
	// the running total, so it is treated as exceeding the limit.
	if (!(bytes >= 0)) bytes = Number.POSITIVE_INFINITY
	budget.remaining -= bytes
	if (budget.exceeded || budget.remaining < 0) {
		budget.exceeded = true
		const e = (budget.error ??= new RangeError(
			`Failed to serialize: the value passed from the sandbox exceeds the maximum serialized size (${budget.limit} bytes, option maxSerializedSize)`,
		))
		;(e as any)[SERIALIZE_ERROR] = true
		// Stash so the message survives if this throw happens inside a guest callback.
		stashSerializeError(ctx, e)
		throw e
	}
}
