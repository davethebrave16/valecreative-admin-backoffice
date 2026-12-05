import { google, type drive_v3 } from 'googleapis'
import type { Config } from './config.js'
import { RefusalError, refuse } from './errors.js'

let client: drive_v3.Drive | undefined

// Read-only Drive access with the same service account as Firebase. The folder is shared with the
// service account email as Viewer; no IAM role is involved.
export const getDrive = (config: Config): drive_v3.Drive => {
	if (client) return client
	const auth = new google.auth.GoogleAuth({
		keyFile: config.credentialsPath,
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
		const res = await getDrive(config).files.get({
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
