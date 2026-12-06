import { DocumentReference, FieldValue, type DocumentData, type Firestore, type UpdateData } from 'firebase-admin/firestore'
import { z } from 'zod'
import type { Config } from './config.js'

// Every write tool takes this: the token returned by the dry run of the identical call (decision D11).
export const CONFIRMATION_TOKEN_FIELD = z
	.string()
	.optional()
	.describe('Required for a real write: the confirmationToken returned by the dry run of these exact arguments, after David approved the recap.')

// Stamps identical in shape to the backoffice dataProvider (createdAt/createdByAdmin on create,
// updatedAt/updatedByAdmin on update), with the assistant's configurable id instead of an e-mail.
export const stampCreate = (config: Config) => ({ createdAt: new Date(), createdByAdmin: config.assistantAdminId })
export const stampUpdate = (config: Config) => ({ updatedAt: new Date(), updatedByAdmin: config.assistantAdminId })

// Placeholder id returned by a dry-run create_artwork, so the rest of the flow (import → attach) can be
// dry-run too. Never accepted by a real write.
const DRY_RUN_ID_PREFIX = 'DRYRUN:'
export const dryRunArtworkId = (slug: string): string => `${DRY_RUN_ID_PREFIX}${slug}`
export const parseDryRunArtworkId = (id: string): { slug: string } | null =>
	id.startsWith(DRY_RUN_ID_PREFIX) ? { slug: id.slice(DRY_RUN_ID_PREFIX.length) } : null

// A document as the tool reports it (dry-run "wouldWrite" and results): references as paths, deletes
// marked, dates as ISO strings. Admin stamps never appear: only `createdByAssistant`, like every tool output.
export const printable = (value: unknown, assistantAdminId: string): unknown => {
	if (value instanceof DocumentReference) return value.path
	if (value instanceof FieldValue) return '(field removed)'
	if (value instanceof Date) return value.toISOString()
	if (Array.isArray(value)) return value.map((v) => printable(v, assistantAdminId))
	if (value && typeof value === 'object') {
		const out: Record<string, unknown> = {}
		for (const [key, inner] of Object.entries(value)) {
			if (key === 'createdByAdmin') out.createdByAssistant = inner === assistantAdminId
			else if (key !== 'updatedByAdmin') out[key] = printable(inner, assistantAdminId)
		}
		return out
	}
	return value
}

export interface WriteOp {
	ref: DocumentReference
	data: Record<string, unknown>
}

// Firestore allows at most 500 operations per batch (same limit as SeriesArtworksModal).
export const BATCH_LIMIT = 500

export const chunkOps = <T>(ops: T[], size: number = BATCH_LIMIT): T[][] => {
	const chunks: T[][] = []
	for (let i = 0; i < ops.length; i += size) chunks.push(ops.slice(i, i + size))
	return chunks
}

// Commits the updates in sequential batches of at most 500. Not atomic across batches (same as the backoffice
// modal): if a later batch fails the earlier ones stay committed, and the error says how many were.
export const commitInChunks = async (db: Firestore, ops: WriteOp[], size: number = BATCH_LIMIT): Promise<number> => {
	const chunks = chunkOps(ops, size)
	let committed = 0
	for (const chunk of chunks) {
		const batch = db.batch()
		for (const op of chunk) batch.update(op.ref, op.data as UpdateData<DocumentData>)
		try {
			await batch.commit()
		} catch (error) {
			throw new Error(`Batch ${committed + 1} of ${chunks.length} failed after ${committed} committed (${committed * size} writes already applied): ${error instanceof Error ? error.message : String(error)}`)
		}
		committed++
	}
	return committed
}
