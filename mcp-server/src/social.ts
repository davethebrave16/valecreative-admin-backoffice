// Pure helpers of upload_social_assets: what may be uploaded, from where, to where. Nothing here talks to
// Firebase. Destination is ALWAYS `social/<YYYY-MM>/<file name>`; the source is ALWAYS inside
// `<SOCIAL_SOURCE_DIR>/<YYYY-MM>/`.
import { lstat, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, relative } from 'node:path'

export const SOCIAL_PREFIX = 'social'
export const MAX_FILES_PER_BATCH = 20

const MB = 1024 * 1024
export const MAX_IMAGE_BYTES = 20 * MB
export const MAX_VIDEO_BYTES = 300 * MB

export const MONTH_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/
// Lowercase letters, digits, "-", "_" and "." only, starting with a letter or digit (so never "." or "..").
export const FILE_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,99}$/

export interface SocialType {
	contentType: string
	kind: 'image' | 'video'
	maxBytes: number
}

export const SOCIAL_TYPES: Record<string, SocialType> = {
	jpg: { contentType: 'image/jpeg', kind: 'image', maxBytes: MAX_IMAGE_BYTES },
	jpeg: { contentType: 'image/jpeg', kind: 'image', maxBytes: MAX_IMAGE_BYTES },
	png: { contentType: 'image/png', kind: 'image', maxBytes: MAX_IMAGE_BYTES },
	mp4: { contentType: 'video/mp4', kind: 'video', maxBytes: MAX_VIDEO_BYTES },
}

export const currentMonth = (now: Date = new Date()): string => `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`

export const destinationPath = (month: string, fileName: string): string => `${SOCIAL_PREFIX}/${month}/${fileName}`

// A problem text, or null when the name is acceptable. Slashes, "..", spaces and capitals all fail the pattern.
export const fileNameProblem = (name: string): string | null => {
	if (FILE_NAME_PATTERN.test(name)) return null
	return `"${name}" is not an accepted file name: only lowercase letters, digits, "-", "_" and "." are allowed (no folders, spaces or capitals), starting with a letter or digit, up to 100 characters. The name is used as it is, so rename the file in the source folder.`
}

export const socialTypeOf = (name: string): SocialType | undefined => {
	const dot = name.lastIndexOf('.')
	return dot < 0 ? undefined : SOCIAL_TYPES[name.slice(dot + 1)]
}

// The first bytes must match the extension: a PNG renamed .jpg or a MOV renamed .mp4 is refused, not trusted.
export const contentMatchesType = (type: SocialType, name: string, head: Buffer): boolean => {
	const ext = name.slice(name.lastIndexOf('.') + 1)
	if (ext === 'png') return head.length >= 8 && head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
	if (type.kind === 'image') return head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff
	// MP4: an ftyp box first, and not a QuickTime (.mov) one
	return head.length >= 12 && head.toString('latin1', 4, 8) === 'ftyp' && head.toString('latin1', 8, 12) !== 'qt  '
}

export const isInside = (parent: string, child: string): boolean => {
	const rel = relative(parent, child)
	return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

export type ResolvedSource = { ok: true; path: string; sizeBytes: number } | { ok: false; problem: string }

// <root>/<month>/<name>, with every symlink resolved: the real file must be a regular file inside the real
// month folder, which must itself be inside the real root. A link that leaves the folder is refused.
export const resolveSourceFile = async (rootDir: string, month: string, name: string): Promise<ResolvedSource> => {
	let root: string
	try {
		root = await realpath(rootDir)
	} catch {
		return { ok: false, problem: `the social source folder does not exist: ${rootDir} (set SOCIAL_SOURCE_DIR)` }
	}
	let monthDir: string
	try {
		monthDir = await realpath(join(root, month))
	} catch {
		return { ok: false, problem: `there is no folder for ${month} in ${root}` }
	}
	if (!isInside(root, monthDir)) return { ok: false, problem: `the ${month} folder is a link that leaves the social source folder` }
	const candidate = join(monthDir, name)
	let real: string
	try {
		await lstat(candidate)
		real = await realpath(candidate)
	} catch {
		return { ok: false, problem: `"${name}" was not found in ${monthDir}` }
	}
	if (!isInside(monthDir, real) || real === monthDir) return { ok: false, problem: `"${name}" is a link that leaves the ${month} folder` }
	const info = await stat(real)
	if (!info.isFile()) return { ok: false, problem: `"${name}" is not a regular file` }
	return { ok: true, path: real, sizeBytes: info.size }
}

export interface BatchOutcome<Item, Done> {
	uploaded: Done[]
	/** The item whose upload failed (the batch stops there). */
	failed?: { item: Item; error: unknown }
	/** Items after the failed one, never attempted. */
	notAttempted: Item[]
}

// Runs the uploads one by one and stops at the first failure.
export const runBatch = async <Item, Done>(items: Item[], upload: (item: Item) => Promise<Done>): Promise<BatchOutcome<Item, Done>> => {
	const uploaded: Done[] = []
	for (const [index, item] of items.entries()) {
		try {
			uploaded.push(await upload(item))
		} catch (error) {
			return { uploaded, failed: { item, error }, notAttempted: items.slice(index + 1) }
		}
	}
	return { uploaded, notAttempted: [] }
}
