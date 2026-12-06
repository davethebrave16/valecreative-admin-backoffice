import { ConfigError, loadConfig } from './config.js'
import { appendDriveImports, driveImportKey, readDriveImports, type DriveImportRecord } from './driveImports.js'
import { listFolderImages } from './drive.js'
import { getBucket, getDb } from './firebase.js'

// One-time (re-runnable) reconciliation: which Drive files were already uploaded as artwork images?
// Matching is by CONTENT, not by name: the backoffice uploads the original bytes unchanged, so the Drive
// md5Checksum equals the Storage md5Hash of the uploaded object. Only object metadata is read (no downloads).
// Files edited before upload (e.g. Lightroom exports) do not match and stay "new".
//
//   npm run reconcile            dry run: report only
//   npm run reconcile -- --write append the matches to the mapping file
//   add --verbose to also print every match

const objectPath = (downloadUrl: unknown): string | undefined => {
	if (typeof downloadUrl !== 'string') return undefined
	try {
		const encoded = new URL(downloadUrl).pathname.split('/o/')[1]
		return encoded ? decodeURIComponent(encoded) : undefined
	} catch {
		return undefined
	}
}

const hexFromBase64 = (base64: string): string => Buffer.from(base64, 'base64').toString('hex')

interface StorageImage {
	path: string
	md5: string
	artworkId: string
	role: 'cover' | 'gallery'
}

const main = async (): Promise<void> => {
	const write = process.argv.includes('--write')
	const config = loadConfig()
	const db = getDb(config)
	console.error(`${write ? 'WRITE' : 'DRY RUN'} · project ${config.projectId} · mapping file ${config.driveImportsPath}`)

	const [{ images: driveImages }, artworks, galleryDocs, [objects]] = await Promise.all([
		listFolderImages(config),
		db.collection('artworks').select('slug', 'coverImage').get(),
		db.collectionGroup('gallery').select('original').get(),
		getBucket(config).getFiles({ prefix: 'artworks/' }),
	])

	// Storage paths that a document actually references (orphan folders are ignored, see CLAUDE.md).
	const coverOwner = new Map<string, string>() // storage path → artwork id
	for (const a of artworks.docs) {
		const path = objectPath(a.get('coverImage')?.original)
		if (path) coverOwner.set(path, a.id)
	}
	const galleryReferenced = new Set<string>()
	for (const g of galleryDocs.docs) {
		const path = objectPath(g.get('original'))
		if (path) galleryReferenced.add(path)
	}
	const slugById = new Map(artworks.docs.map((a) => [a.id, String(a.get('slug'))]))

	const stored: StorageImage[] = []
	let orphans = 0
	for (const file of objects) {
		const md5Base64 = file.metadata.md5Hash
		if (typeof md5Base64 !== 'string') continue
		const md5 = hexFromBase64(md5Base64)
		const coverArtwork = coverOwner.get(file.name)
		const galleryMatch = /^artworks\/([^/]+)\/gallery\/[^/]+\/[^/]+$/.exec(file.name)
		if (coverArtwork) stored.push({ path: file.name, md5, artworkId: coverArtwork, role: 'cover' })
		else if (galleryMatch && galleryReferenced.has(file.name)) stored.push({ path: file.name, md5, artworkId: galleryMatch[1], role: 'gallery' })
		else orphans++
	}

	const byMd5 = new Map<string, StorageImage[]>()
	for (const s of stored) byMd5.set(s.md5, [...(byMd5.get(s.md5) ?? []), s])

	const matches: Omit<DriveImportRecord, 'recordedAt'>[] = []
	const lines: string[] = []
	let withoutMd5 = 0
	for (const image of driveImages) {
		if (!image.md5) {
			withoutMd5++
			continue
		}
		for (const s of byMd5.get(image.md5) ?? []) {
			matches.push({ driveFileId: image.id, artworkId: s.artworkId, role: s.role, storagePath: s.path, md5: image.md5, source: 'reconcile' })
			lines.push(`  ${image.name}  →  ${slugById.get(s.artworkId) ?? s.artworkId} (${s.role})`)
		}
	}

	const known = new Set(readDriveImports(config).map(driveImportKey))
	const fresh = matches.filter((m) => !known.has(driveImportKey(m)))
	const matchedDriveFiles = new Set(matches.map((m) => m.driveFileId))

	console.log(`Drive images:            ${driveImages.length}${withoutMd5 ? ` (${withoutMd5} without md5, skipped)` : ''}`)
	console.log(`Storage image objects:   ${stored.length} referenced by a document, ${orphans} orphan/unreadable (ignored)`)
	console.log(`Drive files matched:     ${matchedDriveFiles.size}  (${matches.length} Storage objects)`)
	console.log(`Still new (no match):    ${driveImages.length - matchedDriveFiles.size - withoutMd5}`)
	console.log(`Already in mapping file: ${matches.length - fresh.length}`)
	console.log(`To ${write ? 'write' : 'write with --write'}:${' '.repeat(write ? 14 : 3)}${fresh.length}`)
	if (process.argv.includes('--verbose') && lines.length > 0) console.log(`\nMatches:\n${lines.join('\n')}`)
	const unmatched = driveImages.filter((image) => image.md5 && !matchedDriveFiles.has(image.id))
	if (unmatched.length > 0) {
		console.log(`\nNew (no content match in Storage):\n${unmatched.map((i) => `  ${i.name}  (${i.id})`).join('\n')}`)
	}

	if (write) {
		const written = appendDriveImports(config, matches)
		console.log(`\nWrote ${written} record(s) to ${config.driveImportsPath}`)
	} else if (fresh.length > 0) {
		console.log('\nDry run: nothing written. Re-run with `npm run reconcile -- --write` to save the mapping.')
	}
}

main().catch((error: unknown) => {
	console.error(error instanceof ConfigError ? error.message : `Fatal: ${error instanceof Error ? error.message : String(error)}`)
	process.exit(1)
})
