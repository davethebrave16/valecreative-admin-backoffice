import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { OutputInfo } from 'sharp'
import { loadSharp } from '../sharp.js'
import { z } from 'zod'
import { toSlug } from '../backoffice.js'
import type { Config } from '../config.js'
import { getDrive, listFolderImages, rethrowDriveError, type DriveImage } from '../drive.js'
import { readDriveImports, type DriveImportRecord } from '../driveImports.js'
import { RefusalError, ok, refuse, runTool, toMcpError, toMcpResult } from '../errors.js'
import { getDb } from '../firebase.js'

const READ_ONLY = { readOnlyHint: true, idempotentHint: true, openWorldHint: true } as const

const DEFAULT_PAGE_SIZE = 30
const MAX_PAGE_SIZE = 100

const encodePageToken = (offset: number): string => Buffer.from(`o:${offset}`).toString('base64url')

const decodePageToken = (token: string | undefined): number => {
	if (!token) return 0
	const match = /^o:(\d+)$/.exec(Buffer.from(token, 'base64url').toString())
	if (!match) {
		throw new RefusalError(refuse('VALIDATION_FAILED', { reason: 'pageToken is not valid.', howToProceed: 'Use the nextPageToken returned by the previous call, or omit it to start from the first page.' }))
	}
	return Number(match[1])
}

const PREVIEW_LONG_SIDE = 1024
const PREVIEW_JPEG_QUALITY = 80
const PREVIEW_MAX_SOURCE_BYTES = 80 * 1024 * 1024

export const registerDriveTools = (server: McpServer, config: Config): void => {
	server.registerTool(
		'list_drive_images',
		{
			title: 'List images in the Drive folder',
			description:
				'Lists image files in the shared Drive folder as compact rows (id, name, sizeBytes, modifiedTime), ordered by name and paged. By default only NEW files are returned (`show: "new"`). Files that look already imported are only counted (`counts.alreadyImported`), never hidden silently; ask for them with `show: "imported"` (rows then carry a short `reason`) or `show: "all"`. "Already imported" comes from (1) the local import map (reliable: content checksum via `npm run reconcile`, plus every import) and (2) a name heuristic (file name, slugified, equals an existing artwork slug: can be wrong). Files edited before upload (e.g. Lightroom exports) do not match by content and stay "new". Paging: `pageSize` (default 30, max 100) and `pageToken` from the previous call; when `truncated` is true there are more rows and `nextPageToken` says how to get them.',
			inputSchema: {
				show: z.enum(['new', 'imported', 'all']).default('new'),
				pageSize: z.number().int().min(1).max(MAX_PAGE_SIZE).default(DEFAULT_PAGE_SIZE),
				pageToken: z.string().optional(),
			},
			annotations: READ_ONLY,
		},
		runTool(async (args: { show: 'new' | 'imported' | 'all'; pageSize: number; pageToken?: string }) => {
			const offset = decodePageToken(args.pageToken)
			const [{ images, subfolders }, artworks] = await Promise.all([listFolderImages(config), getDb(config).collection('artworks').select('slug').get()])
			const slugById = new Map(artworks.docs.map((d) => [d.id, String(d.get('slug'))]))
			const slugs = new Set(slugById.values())
			const mapped = new Map<string, DriveImportRecord>()
			for (const record of readDriveImports(config)) if (!mapped.has(record.driveFileId)) mapped.set(record.driveFileId, record)

			const reasonFor = (image: DriveImage): string | null => {
				const record = mapped.get(image.id)
				if (record) return `import map: ${slugById.get(record.artworkId) ?? record.artworkId} (${record.role})`
				const slug = toSlug(image.name.replace(/\.[^.]+$/, ''))
				return slug && slugs.has(slug) ? `name matches slug ${slug} (heuristic)` : null
			}

			const annotated = images.map((image) => ({ image, reason: reasonFor(image) }))
			const newCount = annotated.filter((a) => !a.reason).length
			const matching = annotated.filter((a) => (args.show === 'new' ? !a.reason : args.show === 'imported' ? a.reason : true))
			const page = matching.slice(offset, offset + args.pageSize)
			const end = offset + page.length
			const truncated = end < matching.length
			const withReason = args.show !== 'new'

			return ok({
				show: args.show,
				counts: { totalInFolder: images.length, new: newCount, alreadyImported: images.length - newCount, subfoldersIgnored: subfolders, importMapEntries: mapped.size },
				matching: matching.length,
				returned: page.length,
				offset,
				truncated,
				...(truncated ? { nextPageToken: encodePageToken(end), truncatedNote: `Showing ${page.length} of ${matching.length}. Call again with pageToken to see the remaining ${matching.length - end}.` } : {}),
				images: page.map(({ image, reason }) => ({
					id: image.id,
					name: image.name,
					sizeBytes: image.sizeBytes,
					modifiedTime: image.modifiedTime,
					...(withReason && reason ? { reason } : {}),
				})),
			})
		}),
	)

	server.registerTool(
		'preview_drive_image',
		{
			title: 'Preview one Drive image',
			description:
				'Returns ONE image from the Drive folder as an image block, so you can look at it: EXIF-rotated, long side 1024 px, JPEG. One image per call; it is a preview only (nothing is uploaded or written). Use the `id` from list_drive_images.',
			inputSchema: {
				driveFileId: z.string().min(1),
			},
			annotations: READ_ONLY,
		},
		async (args: { driveFileId: string }) => {
			try {
				const drive = getDrive()
				let meta
				try {
					meta = (await drive.files.get({ fileId: args.driveFileId, fields: 'id,name,mimeType,size,parents', supportsAllDrives: true })).data
				} catch (error) {
					return rethrowDriveError(error)
				}
				if (!meta.parents?.includes(config.driveFolderId)) {
					throw new RefusalError(
						refuse('VALIDATION_FAILED', {
							reason: 'This file is not directly inside the configured Drive folder, so the assistant does not open it.',
							howToProceed: 'Use an id returned by list_drive_images.',
						}),
					)
				}
				if (!meta.mimeType || !/^image\//.test(meta.mimeType)) {
					throw new RefusalError(refuse('VALIDATION_FAILED', { reason: `"${meta.name}" is not an image (${meta.mimeType}).`, howToProceed: 'Choose an image file.' }))
				}
				if (Number(meta.size ?? 0) > PREVIEW_MAX_SOURCE_BYTES) {
					throw new RefusalError(
						refuse('VALIDATION_FAILED', {
							reason: `"${meta.name}" is ${Math.round(Number(meta.size) / 1048576)} MB, above the ${PREVIEW_MAX_SOURCE_BYTES / 1048576} MB preview limit.`,
							howToProceed: 'Ask David for a smaller export of this image.',
						}),
					)
				}

				const download = await drive.files.get({ fileId: args.driveFileId, alt: 'media', supportsAllDrives: true }, { responseType: 'arraybuffer' })
				const source = Buffer.from(download.data as ArrayBuffer)

				const sharp = await loadSharp()
				let preview: { data: Buffer; info: OutputInfo }
				let original: { width: number; height: number }
				try {
					const info = await sharp(source).metadata()
					const swap = (info.orientation ?? 1) >= 5
					original = { width: (swap ? info.height : info.width) ?? 0, height: (swap ? info.width : info.height) ?? 0 }
					preview = await sharp(source)
						.rotate()
						.resize({ width: PREVIEW_LONG_SIDE, height: PREVIEW_LONG_SIDE, fit: 'inside', withoutEnlargement: true })
						.jpeg({ quality: PREVIEW_JPEG_QUALITY })
						.toBuffer({ resolveWithObject: true })
				} catch {
					throw new RefusalError(
						refuse('VALIDATION_FAILED', {
							reason: `"${meta.name}" could not be decoded as an image (${meta.mimeType}).`,
							howToProceed: 'Ask David for a JPEG or PNG export of this image.',
						}),
					)
				}

				const text = toMcpResult(
					ok({ driveFileId: meta.id, name: meta.name, originalWidth: original.width, originalHeight: original.height, previewWidth: preview.info.width, previewHeight: preview.info.height }),
				).content
				return { content: [...text, { type: 'image' as const, data: preview.data.toString('base64'), mimeType: 'image/jpeg' }] }
			} catch (error) {
				if (error instanceof RefusalError) return toMcpResult(error.refusal)
				return toMcpError(error)
			}
		},
	)
}
