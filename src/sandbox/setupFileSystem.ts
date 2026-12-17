import { type IFs, type NestedDirectoryJSON, Volume } from 'memfs'
import { createVirtualFileSystem } from '../createVirtualFileSystem.js'
import type { SandboxBaseOptions } from '../types/SandboxOptions.js'

type FsLike = Pick<IFs, 'readdirSync' | 'lstatSync' | 'readFileSync'>

/**
 * The memfs volume behind `mountFs`, when it is a memfs file system: a `Volume`, or the `fs` object
 * that `memfs()` / `createFsFromVolume()` return (it carries its volume as `__vol`).
 */
const getMemfsVolume = (input: unknown): Volume | undefined => {
	if (input instanceof Volume) {
		return input
	}
	const vol = typeof input === 'object' && input !== null ? (input as { __vol?: unknown }).__vol : undefined
	return vol instanceof Volume ? vol : undefined
}

/** Something with file-system methods that is not memfs, such as the host's own `node:fs`. */
const looksLikeFileSystem = (input: unknown) =>
	typeof input === 'object' && input !== null && typeof (input as Partial<IFs>).readFileSync === 'function'

/**
 * Copy every file and directory of a mounted file system into directory JSON. File contents stay
 * Buffers, so binary files survive. Symbolic links are skipped.
 */
const toDirectoryJson = (fs: FsLike, dir = '/'): NestedDirectoryJSON => {
	const json: NestedDirectoryJSON = {}
	for (const name of fs.readdirSync(dir) as string[]) {
		const path = dir === '/' ? `/${name}` : `${dir}/${name}`
		const stat = fs.lstatSync(path)
		if (stat.isDirectory()) {
			json[name] = toDirectoryJson(fs, path)
		} else if (stat.isFile()) {
			json[name] = fs.readFileSync(path) as Buffer
		}
	}
	return json
}

/**
 * Build the sandbox's virtual file system.
 *
 * A memfs file system given as `mountFs` is copied into the virtual file system, like directory
 * JSON, so the sandbox still gets its built-in `node_modules`. Using the mounted file system
 * directly left them out, so every run failed with `Module '/node_modules/buffer' not installed`.
 * Before, a `memfs()` `fs` object was even treated as directory JSON and the run never finished.
 * The copy is a snapshot: files the guest writes do not reach the mounted file system.
 */
export const setupFileSystem = (runtimeOptions: SandboxBaseOptions): IFs => {
	const { mountFs } = runtimeOptions
	const volume = getMemfsVolume(mountFs)
	if (volume) {
		return createVirtualFileSystem({ ...runtimeOptions, mountFs: toDirectoryJson(volume) }).fs
	}
	if (looksLikeFileSystem(mountFs)) {
		// Never walk or expose a real file system, such as the host's own `node:fs`.
		throw new TypeError('mountFs must be directory JSON or a memfs file system (Volume or memfs() fs)')
	}
	return createVirtualFileSystem(runtimeOptions).fs
}
