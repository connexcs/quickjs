import type { IFs, NestedDirectoryJSON, Volume } from 'memfs'
import type { default as TS } from 'typescript'

/**
 * Crypto module security options. A limit that is `NaN`, negative or not a number is ignored
 * and its default applies.
 */
export type CryptoOptions = {
	/**
	 * Enable or disable the crypto module entirely
	 * @default true
	 */
	enabled?: boolean

	/**
	 * Maximum size in bytes for randomBytes() calls
	 * @default 65536 (64KB)
	 */
	maxRandomBytes?: number

	/**
	 * Maximum iterations allowed for pbkdf2Sync()
	 * @default 1000000
	 */
	maxPbkdf2Iterations?: number

	/**
	 * Maximum cost parameter (N) for scryptSync()
	 * @default 32768
	 */
	maxScryptCost?: number

	/**
	 * Maximum block size parameter (r, alias blockSize) for scryptSync().
	 * Memory use scales with N * r and CPU time with N * r * p.
	 * @default 16
	 */
	maxScryptBlockSize?: number

	/**
	 * Maximum parallelization parameter (p, alias parallelization) for scryptSync().
	 * CPU time scales linearly with p.
	 * @default 4
	 */
	maxScryptParallelization?: number

	/**
	 * Maximum key length in bytes for key derivation functions
	 * @default 1024
	 */
	maxKeyLength?: number

	/**
	 * Maximum key length for HKDF operations
	 * @default 1024
	 */
	maxHkdfKeyLength?: number
}

export type RuntimeOptions = {
	/**
	 * The maximum time in milliseconds a script can run.
	 * Unset or set to 0 for unlimited execution time.
	 */
	executionTimeout?: number
	/**
	 * Mount a virtual file system: directory JSON, or a memfs `Volume` or `memfs()` file system.
	 * The files are copied into the sandbox's file system, next to its built-in modules, when the
	 * sandbox starts. Files the guest writes do not reach a mounted memfs file system.
	 * @link https://github.com/streamich/memfs
	 */
	mountFs?: NestedDirectoryJSON | IFs | Volume
	/**
	 * Mount custom node_modules in a virtual file system
	 * @link https://github.com/streamich/memfs
	 */
	nodeModules?: NestedDirectoryJSON
	/**
	 * Enable file capabilities
	 * If enabled, the package node:fs becomes available
	 */
	allowFs?: boolean
	/**
	 * Allow code to make http(s) calls.
	 * When enabled, the global fetch will be available
	 */
	allowFetch?: boolean
	/**
	 * The custom fetch adapter provided as host function in the QuickJS runtime
	 */
	fetchAdapter?: typeof fetch
	/**
	 * Includes test framework
	 * If enabled, the packages chai and mocha become available
	 * They are registered global
	 */
	enableTestUtils?: boolean
	/**
	 * Per default, the console log inside of QuickJS is passed to the host console log.
	 * Here, you can customize the handling and provide your own logging methods.
	 */
	console?: {
		log?: (message?: unknown, ...optionalParams: unknown[]) => void
		error?: (message?: unknown, ...optionalParams: unknown[]) => void
		warn?: (message?: unknown, ...optionalParams: unknown[]) => void
		info?: (message?: unknown, ...optionalParams: unknown[]) => void
		debug?: (message?: unknown, ...optionalParams: unknown[]) => void
		trace?: (message?: unknown, ...optionalParams: unknown[]) => void
		assert?: (condition?: boolean, ...data: unknown[]) => void
		count?: (label?: string) => void
		countReset?: (label?: string) => void
		dir?: (item?: unknown, options?: object) => void
		dirxml?: (...data: unknown[]) => void
		group?: (...label: unknown[]) => void
		groupCollapsed?: (...label: unknown[]) => void
		groupEnd?: () => void
		table?: (tabularData?: unknown, properties?: string[]) => void
		time?: (label?: string) => void
		timeEnd?: (label?: string) => void
		timeLog?: (label?: string, ...data: unknown[]) => void
		clear?: () => void
	}
	/**
	 * Key-value list of ENV vars, which should be available in QuickJS
	 * It is not limited to primitives like string and numbers.
	 * Objects, arrays and functions can be provided as well.
	 *
	 * @example
	 * ```js
	 * // in config
	 * {
	 *   env: {
	 *     My_ENV: 'my var'
	 *   }
	 * }
	 *
	 * // inside of QuickJS
	 * console.log(env.My_ENV) // outputs: my var
	 * ```
	 */
	env?: Record<string, unknown>
	/**
	 * The object is synchronized between host and guest system.
	 * This means, the values on the host, can be set by the guest system
	 */
	dangerousSync?: Record<string, unknown>
	/**
	 * Transpile all typescript files to javascript file in mountFs
	 * Requires dependency typescript to be installed
	 */
	transformTypescript?: boolean
	/**
	 * The Typescript compiler options for transpiling files from typescript to JavaScript
	 */
	transformCompilerOptions?: TS.CompilerOptions

	/**
	 * Crypto module security options
	 * Configure limits and restrictions for cryptographic operations
	 */
	crypto?: CryptoOptions
}
