import { google, type drive_v3 } from 'googleapis'
import type { Config } from './config.js'
import { RefusalError, refuse } from './errors.js'

let client: drive_v3.Drive | undefined

// Read-only Drive access with the same service account as Firebase (credentials come from
// GOOGLE_APPLICATION_CREDENTIALS via application default credentials). The folder is shared with the
// service account email as Viewer; no IAM role is involved.
export const getDrive = (): drive_v3.Drive => {
	if (client) return client
	const auth = new google.auth.GoogleAuth({
		scopes: ['https://www.googleapis.com/auth/drive.readonly'],
	})
	client = google.drive({ version: 'v3', auth })
	return client
}

// Maps a googleapis failure to DRIVE_ACCESS_DENIED / NOT_FOUND; anything else is rethrown untouched.
export const rethrowDriveError = (error: unknown): never => {
	const status = (error as { code?: number; status?: number }).code ?? (error as { status?: number }).status
	if (status === 403 || status === 404) {
		throw new RefusalError(
			refuse('DRIVE_ACCESS_DENIED', {
				reason:
					'Drive answered that the folder or file is not accessible. Either it is not shared with the assistant’s service account, or it does not exist.',
			}),
		)
	}
	throw error
}

// Used by `--check`: proves the configured folder is reachable and returns its name.
export const checkDriveFolder = async (config: Config): Promise<string> => {
	try {
		const res = await getDrive().files.get({
			fileId: config.driveFolderId,
			fields: 'id,name,mimeType',
			supportsAllDrives: true,
		})
		if (res.data.mimeType !== 'application/vnd.google-apps.folder') {
			throw new Error(`DRIVE_FOLDER_ID points to "${res.data.name}", which is not a folder`)
		}
		return res.data.name ?? config.driveFolderId
	} catch (error) {
		return rethrowDriveError(error)
	}
}

export interface DriveImage {
	id: string
	name: string
	mimeType: string
	sizeBytes: number | null
	modifiedTime: string | null
	thumbnailLink: string | null
	/** Hex MD5 of the original bytes (Drive only provides it for binary files). */
	md5: string | null
}

// All non-trashed image files directly inside the configured folder (subfolders are not entered).
export const listFolderImages = async (config: Config): Promise<{ images: DriveImage[]; subfolders: number }> => {
	const drive = getDrive()
	const images: DriveImage[] = []
	let subfolders = 0
	let pageToken: string | undefined
	try {
		do {
			const res = await drive.files.list({
				q: `'${config.driveFolderId}' in parents and trashed = false`,
				fields: 'nextPageToken, files(id,name,mimeType,size,modifiedTime,thumbnailLink,md5Checksum)',
				pageSize: 200,
				orderBy: 'name',
				supportsAllDrives: true,
				includeItemsFromAllDrives: true,
				pageToken,
			})
			for (const f of res.data.files ?? []) {
				if (f.mimeType === 'application/vnd.google-apps.folder') subfolders++
				else if (f.id && f.name && f.mimeType && /^image\//.test(f.mimeType)) {
					images.push({
						id: f.id,
						name: f.name,
						mimeType: f.mimeType,
						sizeBytes: f.size ? Number(f.size) : null,
						modifiedTime: f.modifiedTime ?? null,
						thumbnailLink: f.thumbnailLink ?? null,
						md5: f.md5Checksum ?? null,
					})
				}
			}
			pageToken = res.data.nextPageToken ?? undefined
		} while (pageToken)
	} catch (error) {
		rethrowDriveError(error)
	}
	return { images, subfolders }
}
