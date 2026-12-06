import type { default as SharpFn } from 'sharp'

// sharp is a native module. Loading it lazily keeps a problem with it (missing or wrong binary for the runtime that
// started the server) from taking the whole server down at startup: only the tools that process images fail, with a
// message that says why.
let cached: Promise<typeof SharpFn> | undefined

export const loadSharp = (): Promise<typeof SharpFn> => {
	cached ??= import('sharp').then(
		(module) => module.default,
		(error: unknown) => {
			cached = undefined
			throw new Error(`The image library (sharp) could not be loaded in this runtime (${process.platform}-${process.arch}, Node ${process.version}): ${error instanceof Error ? error.message : String(error)}`)
		},
	)
	return cached
}
