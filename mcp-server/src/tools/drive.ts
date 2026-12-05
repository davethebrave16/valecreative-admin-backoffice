import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import sharp, { type OutputInfo } from 'sharp'
import { z } from 'zod'
import { toSlug } from '../backoffice.js'
import type { Config } from '../config.js'
import { getDrive, listFolderImages, rethrowDriveError, type DriveImage } from '../drive.js'
import { readDriveImports, type DriveImportRecord } from '../driveImports.js'
import { RefusalError, ok, refuse, runTool, toMcpError, toMcpResult } from '../errors.js'
import { getDb } from '../firebase.js'

const READ_ONLY = { readOnlyHint: true, idempotentHint: true, openWorldHint: true } as const

type ImportedHint =
	| { by: 'import_map'; artworkId: string; artworkSlug: string | null; role: DriveImportRecord['role']; source: DriveImportRecord['source'] }
	| { by: 'name_heuristic'; matchingSlug: string }

const PREVIEW_LONG_SIDE = 1024
const PREVIEW_JPEG_QUALITY = 80
const PREVIEW_MAX_SOURCE_BYTES = 80 * 1024 * 1024

export const registerDriveTools = (server: McpServer, config: Config): void => {
	server.registerTool(
		'list_drive_images',
		{
			title: 'List images in the Drive folder',
			description:
				'Lists the image files in the shared Drive folder (id, name, type, size, modified time, thumbnail link). With `onlyNew` (default true) files that look already imported are left out of `images` and listed in `skipped` with the reason, so nothing is hidden silently. "Already imported" comes from (1) the local import map (reliable: built by content checksum via `npm run reconcile` and by every import) and (2) a name heuristic (file name, slugified, equals an existing artwork slug: can be wrong). Files edited before upload (e.g. Lightroom exports) do not match by content and stay "new".',
			inputSchema: {
				onlyNew: z.boolean().default(true),
			},
			annotations: READ_ONLY,
		},
		runTool(async (args: { onlyNew: boolean }) => {
			const [{ images, subfolders }, artworks] = await Promise.all([listFolderImages(config), getDb(config).collection('artworks').select('slug').get()])
			const slugById = new Map(artworks.docs.map((d) => [d.id, String(d.get('slug'))]))
			const slugs = new Set(slugById.values())
			const mapped = new Map<string, DriveImportRecord>()
			for (const record of readDriveImports(config)) if (!mapped.has(record.driveFileId)) mapped.set(record.driveFileId, record)

			const hintFor = (image: DriveImage): ImportedHint | null => {
				const record = mapped.get(image.id)
				if (record) {
					return { by: 'import_map', artworkId: record.artworkId, artworkSlug: slugById.get(record.artworkId) ?? null, role: record.role, source: record.source }
				}
				const slug = toSlug(image.name.replace(/\.[^.]+$/, ''))
				return slug && slugs.has(slug) ? { by: 'name_heuristic', matchingSlug: slug } : null
			}

			const annotated = images.map((image) => ({ image, hint: hintFor(image) }))
			const shown = args.onlyNew ? annotated.filter((a) => !a.hint) : annotated
			const publicImage = ({ md5: _md5, ...rest }: DriveImage) => rest

			return ok({
				folderId: config.driveFolderId,
				totalImagesInFolder: images.length,
				subfoldersIgnored: subfolders,
				importMapEntries: mapped.size,
				images: shown.map(({ image, hint }) => ({ ...publicImage(image), ...(args.onlyNew ? {} : { alreadyImported: hint }) })),
				skipped: args.onlyNew ? annotated.filter((a) => a.hint).map(({ image, hint }) => ({ id: image.id, name: image.name, reason: hint })) : [],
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
