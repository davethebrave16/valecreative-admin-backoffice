import { createHash, randomUUID } from 'node:crypto'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { encode } from 'blurhash'
import { loadSharp } from '../sharp.js'
import { z } from 'zod'
import { coverFileName, fileExtension, fileNameFromUrl, galleryFileName } from '../backoffice.js'
import { appendAudit } from '../audit.js'
import { isDryRun, type Config } from '../config.js'
import { getDrive, rethrowDriveError } from '../drive.js'
import { appendDriveImports, readDriveImports } from '../driveImports.js'
import { verifyPublicDownload } from '../downloadCheck.js'
import { RefusalError, ok, refuse, runTool, warn, type ToolResult, type ToolWarning } from '../errors.js'
import { getBucket, getDb } from '../firebase.js'
import { backofficeUrl } from '../links.js'
import { issueConfirmation, normalizePayload, spendConfirmation, verifyConfirmation } from '../confirmations.js'
import { CONFIRMATION_TOKEN_FIELD, stampCreate, stampUpdate, parseDryRunArtworkId, printable } from '../writes.js'
import { readGallery } from './artworks.js'

const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true } as const
const DRY_RUN_FIELD = z.boolean().optional().describe('Report what would happen without uploading or writing anything. Always true when the server runs with DRY_RUN=true.')

// Same value as IMAGE_UPLOAD_METADATA in src/utils/storageUtils.ts (that file imports the client SDK, so it
// cannot be imported here). test/image-metadata.parity.ts fails if the two ever diverge.
export const CACHE_CONTROL = 'public, max-age=31536000, immutable'

const ALLOWED_MIME = ['image/jpeg', 'image/png', 'image/webp']
const MAX_IMPORT_BYTES = 100 * 1024 * 1024
const BLURHASH_THUMB_WIDTH = 64 // same as ImageUploadInput.tsx

// The ImageObject exactly as the backoffice stores it (see ImageUploadInput.tsx / GalleryTab.tsx).
const imageObjectSchema = z.object({
	original: z.string().describe('Storage download URL returned by import_image_from_drive'),
	alt: z.string(),
	width: z.number(),
	height: z.number(),
	blurHash: z.string(),
	uploadedAt: z.string().describe('ISO date string'),
})
type ImageObjectInput = z.infer<typeof imageObjectSchema>

const refuseValidation = (reason: string, howToProceed?: string) => new RefusalError(refuse('VALIDATION_FAILED', { reason, ...(howToProceed ? { howToProceed } : {}) }))

// …/v0/b/{bucket}/o/{encoded path}?alt=media&token=… → decoded object path, only for OUR bucket.
export const storagePathFromDownloadUrl = (config: Config, downloadUrl: string): string | null => {
	try {
		const url = new URL(downloadUrl)
		if (!config.usesEmulator && url.hostname !== 'firebasestorage.googleapis.com') return null
		const prefix = `/v0/b/${config.storageBucket}/o/`
		if (!url.pathname.startsWith(prefix)) return null
		return decodeURIComponent(url.pathname.slice(prefix.length))
	} catch {
		return null
	}
}

// Dimensions after EXIF rotation + a 4×3 BlurHash of a 64 px-wide thumbnail, like the browser does
// (naturalWidth/Height apply EXIF orientation; the thumbnail height is round(height/width*64)).
const analyzeImage = async (bytes: Buffer): Promise<{ width: number; height: number; blurHash: string }> => {
	const sharp = await loadSharp()
	const meta = await sharp(bytes).metadata()
	const swap = (meta.orientation ?? 1) >= 5
	const width = (swap ? meta.height : meta.width) ?? 0
	const height = (swap ? meta.width : meta.height) ?? 0
	if (!width || !height) throw new Error('could not read the image size')
	const thumbHeight = Math.max(1, Math.round((height / width) * BLURHASH_THUMB_WIDTH))
	const { data } = await sharp(bytes)
		.rotate()
		.resize(BLURHASH_THUMB_WIDTH, thumbHeight, { fit: 'fill' })
		.ensureAlpha()
		.raw()
		.toBuffer({ resolveWithObject: true })
	return { width, height, blurHash: encode(new Uint8ClampedArray(data), BLURHASH_THUMB_WIDTH, thumbHeight, 4, 3) }
}

// Same format as the browser SDK's getDownloadURL (the site's image.remotePatterns and fileNameFromUrl rely on it).
export const downloadUrl = (config: Config, path: string, token?: string): string => {
	const base = config.usesEmulator ? `http://${process.env.FIREBASE_STORAGE_EMULATOR_HOST}` : 'https://firebasestorage.googleapis.com'
	return `${base}/v0/b/${config.storageBucket}/o/${encodeURIComponent(path)}?alt=media${token ? `&token=${token}` : ''}`
}

export const registerImageTools = (server: McpServer, config: Config): void => {
	server.registerTool(
		'import_image_from_drive',
		{
			title: 'Upload a Drive image to Storage',
			description:
				'Downloads ONE image from the Drive folder and uploads the original bytes unchanged to Firebase Storage, named from the artwork slug exactly like the backoffice (cover: artworks/{uuid}/{slug}.{ext}; gallery: artworks/{artworkId}/gallery/{uuid}/{slug}-{n}.{ext}), with immutable Cache-Control and a download token. Computes width/height (EXIF-rotated) and the BlurHash. Returns the ImageObject to pass to attach_artwork_image. It does NOT touch Firestore: until attach_artwork_image runs, the image is not on the artwork. Appends the file to the local import map so list_drive_images will not offer it again. Only JPEG, PNG and WebP are accepted. The artwork must exist (create_artwork first).',
			inputSchema: {
				driveFileId: z.string().describe('Drive file id from list_drive_images'),
				artworkId: z.string().describe('Id of the artwork (from create_artwork)'),
				role: z.enum(['cover', 'gallery']),
				alt: z.string().optional().describe('Alt text; defaults to the artwork title, like the backoffice'),
				position: z.number().int().min(1).optional().describe('Gallery only: 1-based number used in the file name; defaults to (images already in the gallery) + 1'),
				dryRun: DRY_RUN_FIELD,
				confirmationToken: CONFIRMATION_TOKEN_FIELD,
			},
			annotations: WRITE,
		},
		runTool(async (args: { driveFileId: string; artworkId: string; role: 'cover' | 'gallery'; alt?: string; position?: number; dryRun?: boolean; confirmationToken?: string }): Promise<ToolResult<unknown>> => {
			const db = getDb(config)
			const dry = isDryRun(config, args.dryRun)
			const payload = normalizePayload(args)
			const gate = dry ? undefined : verifyConfirmation('import_image_from_drive', payload, args.confirmationToken)
			const placeholder = parseDryRunArtworkId(args.artworkId)
			if (placeholder && !dry) throw refuseValidation('This artworkId is a placeholder from a dry-run create_artwork, so nothing can be uploaded for it.', 'Run create_artwork for real first.')

			// The artwork: slug for the file name, title for the default alt.
			let slug: string
			let title: string | undefined
			let existingNames: string[] = []
			if (placeholder) slug = placeholder.slug
			else {
				const snap = await db.collection('artworks').doc(args.artworkId).get()
				if (!snap.exists) throw new RefusalError(refuse('NOT_FOUND', { reason: `No artwork with id "${args.artworkId}".` }))
				slug = String(snap.get('slug'))
				title = String(snap.get('title') ?? '')
				if (args.role === 'gallery') existingNames = (await readGallery(config, db, args.artworkId)).map((g) => fileNameFromUrl(String(g.original)))
			}
			const alt = (args.alt ?? title ?? '').trim()
			if (!alt) throw refuseValidation('An alt text is required (there is no artwork title to default to in a dry run with a placeholder id).', 'Pass `alt`.')

			// The Drive file: must be an image directly inside the configured folder.
			const drive = getDrive()
			let meta
			try {
				meta = (await drive.files.get({ fileId: args.driveFileId, fields: 'id,name,mimeType,size,md5Checksum,parents', supportsAllDrives: true })).data
			} catch (error) {
				return rethrowDriveError(error)
			}
			if (!meta.parents?.includes(config.driveFolderId)) throw refuseValidation('This file is not directly inside the configured Drive folder.', 'Use an id returned by list_drive_images.')
			if (!meta.mimeType || !ALLOWED_MIME.includes(meta.mimeType)) throw refuseValidation(`"${meta.name}" is ${meta.mimeType}; only JPEG, PNG and WebP are imported.`, 'Ask David for a JPEG/PNG/WebP export.')
			if (Number(meta.size ?? 0) > MAX_IMPORT_BYTES) throw refuseValidation(`"${meta.name}" is larger than ${MAX_IMPORT_BYTES / 1048576} MB.`, 'Ask David for a smaller export.')

			const warnings: ToolWarning[] = []
			const previous = readDriveImports(config).find((r) => r.driveFileId === args.driveFileId)
			if (previous) {
				warnings.push(warn('POSSIBLE_DUPLICATE', { reason: `This Drive file was already imported (${previous.role} of artwork ${previous.artworkId}, ${previous.storagePath}). Importing again creates a second copy in Storage.`, howToProceed: 'Use the existing image unless David really wants another copy.' }))
			}

			const download = await drive.files.get({ fileId: args.driveFileId, alt: 'media', supportsAllDrives: true }, { responseType: 'arraybuffer' })
			const bytes = Buffer.from(download.data as ArrayBuffer)
			const md5 = createHash('md5').update(bytes).digest('hex')
			if (meta.md5Checksum && meta.md5Checksum !== md5) throw new Error('Downloaded bytes do not match the Drive checksum: not uploading.')

			let analysis
			try {
				analysis = await analyzeImage(bytes)
			} catch {
				throw refuseValidation(`"${meta.name}" could not be decoded as an image.`, 'Ask David for another export.')
			}

			// Storage path: one fresh {uuid} folder per upload, file name derived from the slug.
			const uuid = randomUUID()
			const driveName = meta.name ?? 'image.jpg'
			let storagePath: string
			let position: number | undefined
			if (args.role === 'cover') storagePath = `artworks/${uuid}/${coverFileName(slug, driveName)}`
			else {
				position = args.position ?? existingNames.length + 1
				storagePath = `artworks/${args.artworkId}/gallery/${uuid}/${galleryFileName(slug, position, driveName, existingNames)}`
			}
			// The real call uploads to EXACTLY the path David saw in the dry-run recap.
			const approvedPath = gate?.context.storagePath
			if (typeof approvedPath === 'string') storagePath = approvedPath

			const uploadedAt = new Date().toISOString()
			const describe = (original: string) => ({ original, alt, width: analysis.width, height: analysis.height, blurHash: analysis.blurHash, uploadedAt })
			const nextStep = 'Call attach_artwork_image with this `image` to put it on the artwork.'

			if (dry) {
				appendAudit(config, { tool: 'import_image_from_drive', input: args, dryRun: true, storagePaths: [storagePath], result: 'ok' })
				const confirmation = issueConfirmation('import_image_from_drive', payload, { storagePath }, config.confirmationTtlSeconds)
				const sideEffects = [`Uploads ${bytes.length} bytes to Storage at ${storagePath} (immutable Cache-Control, new download token).`, 'Appends the Drive file to the local import map.', 'Does not touch Firestore: the image is not on the artwork until attach_artwork_image.']
				return ok({ dryRun: true, wouldUpload: { storagePath, contentType: meta.mimeType, cacheControl: CACHE_CONTROL, sizeBytes: bytes.length, md5, downloadToken: '(random UUID, set at upload)' }, wouldAppendToImportMap: { driveFileId: args.driveFileId, artworkId: args.artworkId, role: args.role }, image: describe(downloadUrl(config, storagePath, 'DRY-RUN-TOKEN')), position, sideEffects, nextStep, ...confirmation }, warnings)
			}

			if (gate) spendConfirmation(gate.token)

			// The download token must be set at upload time, together with Cache-Control (the Admin SDK adds none).
			// The URL is then built locally and the token is verified from the object metadata: firebase-admin's
			// getDownloadURL calls the Firebase Storage REST API, which needs a permission the assistant's least-privilege
			// service account does not have (it failed in production after a successful upload), and it would only
			// read back the token we just set. Reading metadata needs storage.objects.get, which the account has.
			const downloadToken = randomUUID()
			const file = getBucket(config).file(storagePath)
			try {
				await file.save(bytes, {
					resumable: false,
					metadata: { contentType: meta.mimeType, cacheControl: CACHE_CONTROL, metadata: { firebaseStorageDownloadTokens: downloadToken } },
				})
				const [stored] = await file.getMetadata()
				if (stored.metadata?.firebaseStorageDownloadTokens !== downloadToken) throw new Error('The download token was not stored on the uploaded object.')
			} catch (error) {
				// The object may exist even if a later step failed: leave a trace, never retry silently.
				appendAudit(config, { tool: 'import_image_from_drive', input: args, dryRun: false, storagePaths: [storagePath], result: 'error' })
				throw error
			}
			const original = downloadUrl(config, storagePath, downloadToken)

			// The URL must really serve the image to an anonymous visitor before anyone can attach it.
			const served = await verifyPublicDownload(original, { contentType: meta.mimeType, sizeBytes: bytes.length, md5 })
			if (!served.ok) {
				appendAudit(config, { tool: 'import_image_from_drive', input: args, dryRun: false, storagePaths: [storagePath], result: 'refused', code: 'UPLOAD_VERIFICATION_FAILED' })
				throw new RefusalError(refuse('UPLOAD_VERIFICATION_FAILED', {
					reason: `The image was uploaded to ${storagePath}, but fetching its download URL without credentials failed: ${served.problem}. The image is not returned and not recorded in the import map.`,
					howToProceed: 'Do not attach anything. Tell David, then run the import again (this upload stays in Storage as an orphan folder; the assistant cannot delete it).',
					details: { storagePath, problem: served.problem },
				}))
			}

			appendDriveImports(config, [{ driveFileId: args.driveFileId, artworkId: args.artworkId, role: args.role, storagePath, md5, source: 'import' }])
			appendAudit(config, { tool: 'import_image_from_drive', input: args, dryRun: false, storagePaths: [storagePath], result: 'ok' })

			return ok({ storagePath, extension: fileExtension(driveName), image: describe(original), position, nextStep }, warnings)
		}),
	)
}

export const registerImageAttachTool = (server: McpServer, config: Config): void => {
	server.registerTool(
		'attach_artwork_image',
		{
			title: 'Attach an imported image to an artwork',
			description:
				'Puts an image returned by import_image_from_drive on an artwork: as its cover (field `coverImage`) or as a new gallery image (document in artworks/{id}/gallery, appended last). The image must already exist in Storage under the right path for this artwork. Replacing an existing cover needs `confirmReplaceCover: true` (otherwise NEEDS_CONFIRMATION): the previous image stays in Storage as an orphan folder (known limitation, cleaned by normalize_data.py cleanup-old-files --orphans).',
			inputSchema: {
				artworkId: z.string(),
				role: z.enum(['cover', 'gallery']),
				image: imageObjectSchema,
				confirmReplaceCover: z.boolean().optional().describe('Set only after David confirmed replacing the current cover'),
				dryRun: DRY_RUN_FIELD,
				confirmationToken: CONFIRMATION_TOKEN_FIELD,
			},
			annotations: WRITE,
		},
		runTool(async (args: { artworkId: string; role: 'cover' | 'gallery'; image: ImageObjectInput; confirmReplaceCover?: boolean; dryRun?: boolean; confirmationToken?: string }): Promise<ToolResult<unknown>> => {
			const db = getDb(config)
			const dry = isDryRun(config, args.dryRun)
			const payload = normalizePayload(args)
			const gate = dry ? undefined : verifyConfirmation('attach_artwork_image', payload, args.confirmationToken)
			const issue = () => issueConfirmation('attach_artwork_image', payload, {}, config.confirmationTtlSeconds)
			const placeholder = parseDryRunArtworkId(args.artworkId)
			if (placeholder && !dry) throw refuseValidation('This artworkId is a placeholder from a dry-run create_artwork.', 'Run create_artwork for real first.')

			const image = { ...args.image, alt: args.image.alt.trim() }
			const problems: string[] = []
			if (!image.alt) problems.push('alt must not be empty')
			if (!Number.isInteger(image.width) || image.width <= 0 || !Number.isInteger(image.height) || image.height <= 0) problems.push('width and height must be positive integers')
			if (!image.blurHash) problems.push('blurHash is required')
			if (Number.isNaN(Date.parse(image.uploadedAt))) problems.push('uploadedAt must be an ISO date')
			if (problems.length > 0) throw refuseValidation(`The image object is invalid: ${problems.join('; ')}.`, 'Pass the `image` exactly as returned by import_image_from_drive.')

			// The URL must point at our bucket, at the right place for this role/artwork, and the object must exist.
			const path = storagePathFromDownloadUrl(config, image.original)
			const coverPattern = /^artworks\/[^/]+\/[^/]+$/
			const galleryPrefix = `artworks/${args.artworkId}/gallery/`
			const pathOk = path !== null && (args.role === 'cover' ? coverPattern.test(path) && !path.includes('/gallery/') : path.startsWith(galleryPrefix) && path.split('/').length === 5)
			if (!pathOk) throw refuseValidation(`image.original is not a Storage URL of this project's bucket in the expected place for a ${args.role} image of this artwork.`, 'Use the image returned by import_image_from_drive for the same artworkId and role.')

			let storageChecked = false
			if (!dry) {
				const [exists] = await getBucket(config).file(path).exists()
				if (!exists) throw refuseValidation(`The file ${path} does not exist in Storage.`, 'Run import_image_from_drive first.')
				storageChecked = true
			}

			if (placeholder) {
				appendAudit(config, { tool: 'attach_artwork_image', input: args, dryRun: true, result: 'ok' })
				return ok({ dryRun: true, storageObjectChecked: false, wouldWrite: args.role === 'cover' ? { collection: 'artworks', id: args.artworkId, set: { coverImage: image } } : { collection: `artworks/${args.artworkId}/gallery`, data: printable({ ...image, caption: '', captionEn: '', ...stampCreate(config) }, config.assistantAdminId) }, sideEffects: ['Placeholder artwork: nothing can be written yet.'], ...issue() })
			}

			const ref = db.collection('artworks').doc(args.artworkId)
			const snap = await ref.get()
			if (!snap.exists) throw new RefusalError(refuse('NOT_FOUND', { reason: `No artwork with id "${args.artworkId}".` }))

			if (args.role === 'cover') {
				const currentCover = snap.get('coverImage') as { original?: string; alt?: string } | undefined
				if (currentCover?.original === image.original) return ok({ artworkId: args.artworkId, changed: false, note: 'This image is already the cover.' })
				if (currentCover?.original && !args.confirmReplaceCover) {
					throw new RefusalError(refuse('NEEDS_CONFIRMATION', {
						reason: 'This artwork already has a cover image. Replacing it leaves the previous image in Storage as an orphan folder (known limitation: only deleting the record cleans it up; `normalize_data.py cleanup-old-files --orphans` removes orphans).',
						howToProceed: 'If David confirms, call attach_artwork_image again with confirmReplaceCover: true.',
						details: { currentCover },
					}))
				}
				const update = { coverImage: image, ...stampUpdate(config) }
				if (dry) {
					appendAudit(config, { tool: 'attach_artwork_image', input: args, dryRun: true, documentIds: [args.artworkId], result: 'ok' })
					return ok({ dryRun: true, storageObjectChecked: storageChecked, wouldWrite: { collection: 'artworks', id: args.artworkId, set: printable(update, config.assistantAdminId) }, replacesCover: Boolean(currentCover?.original), sideEffects: [currentCover?.original ? 'Replaces the current cover; the previous image stays in Storage as an orphan folder.' : 'Sets the cover image of the artwork.'], ...issue() })
				}
				if (gate) spendConfirmation(gate.token)
				await ref.update(update)
				appendAudit(config, { tool: 'attach_artwork_image', input: args, dryRun: false, documentIds: [args.artworkId], storagePaths: [path], result: 'ok' })
				return ok({ artworkId: args.artworkId, role: 'cover', changed: true, replacedCover: Boolean(currentCover?.original), backofficeUrl: backofficeUrl(config, 'artworks', args.artworkId) })
			}

			// Gallery image: same document shape as GalleryTab (caption fields start empty), appended last (no imagePosition).
			const existing = await readGallery(config, db, args.artworkId)
			if (existing.some((g) => g.original === image.original)) return ok({ artworkId: args.artworkId, changed: false, note: 'This image is already in the gallery.' })
			const galleryDoc = { ...image, caption: '', captionEn: '', ...stampCreate(config) }
			if (dry) {
				appendAudit(config, { tool: 'attach_artwork_image', input: args, dryRun: true, documentIds: [args.artworkId], result: 'ok' })
				return ok({ dryRun: true, storageObjectChecked: storageChecked, wouldWrite: { collection: `artworks/${args.artworkId}/gallery`, data: printable(galleryDoc, config.assistantAdminId) }, sideEffects: ['Adds one image document to the artwork gallery (appended last).'], ...issue() })
			}
			if (gate) spendConfirmation(gate.token)
			const galleryRef = ref.collection('gallery').doc()
			await galleryRef.set(galleryDoc)
			appendAudit(config, { tool: 'attach_artwork_image', input: args, dryRun: false, documentIds: [args.artworkId, galleryRef.id], storagePaths: [path], result: 'ok' })
			return ok({ artworkId: args.artworkId, role: 'gallery', galleryImageId: galleryRef.id, changed: true, backofficeUrl: backofficeUrl(config, 'artworks', args.artworkId) })
		}),
	)
}
