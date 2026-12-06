import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { Config } from './config.js'

// Persistent mapping Drive file → artwork image (decision for Q3: no schema change). One JSON line per
// record, append-only, kept OUTSIDE the repo (config.driveImportsPath). Written by `npm run reconcile`
// (source "reconcile", matched by content) and by import_image_from_drive (source "import").
export interface DriveImportRecord {
	driveFileId: string
	artworkId: string
	role: 'cover' | 'gallery'
	storagePath: string
	/** Hex MD5 of the original bytes, when known. */
	md5?: string
	source: 'reconcile' | 'import'
	recordedAt: string
}

const isRecord = (value: unknown): value is DriveImportRecord => {
	const v = value as Partial<DriveImportRecord> | null
	return Boolean(v && typeof v.driveFileId === 'string' && typeof v.artworkId === 'string' && typeof v.storagePath === 'string')
}

export const readDriveImports = (config: Config): DriveImportRecord[] => {
	if (!existsSync(config.driveImportsPath)) return []
	const records: DriveImportRecord[] = []
	for (const line of readFileSync(config.driveImportsPath, 'utf8').split('\n')) {
		if (!line.trim()) continue
		try {
			const parsed: unknown = JSON.parse(line)
			if (isRecord(parsed)) records.push(parsed)
		} catch {
			// a malformed line must not hide the rest of the file
		}
	}
	return records
}

export const driveImportKey = (record: Pick<DriveImportRecord, 'driveFileId' | 'storagePath'>): string =>
	`${record.driveFileId}\u0000${record.storagePath}`

// Appends records not already present (same Drive file and Storage path). Returns how many were written.
export const appendDriveImports = (config: Config, records: Omit<DriveImportRecord, 'recordedAt'>[]): number => {
	const known = new Set(readDriveImports(config).map(driveImportKey))
	const fresh = records.filter((r) => !known.has(driveImportKey(r)))
	if (fresh.length === 0) return 0
	mkdirSync(dirname(config.driveImportsPath), { recursive: true })
	const now = new Date().toISOString()
	appendFileSync(config.driveImportsPath, fresh.map((r) => `${JSON.stringify({ ...r, recordedAt: now })}\n`).join(''), { mode: 0o600 })
	return fresh.length
}
