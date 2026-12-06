import { DocumentReference, FieldValue } from 'firebase-admin/firestore'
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
