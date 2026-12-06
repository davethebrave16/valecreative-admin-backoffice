import type { Config } from './config.js'
import { DocumentReference, Timestamp, type DocumentSnapshot } from 'firebase-admin/firestore'

// Firestore values → plain JSON for tool output: references become their document id (like the
// backoffice's flattenRefs), Timestamps become ISO strings.
export const serializeValue = (value: unknown): unknown => {
	if (value instanceof DocumentReference) return value.id
	if (value instanceof Timestamp) return value.toDate().toISOString()
	if (value instanceof Date) return value.toISOString()
	if (Array.isArray(value)) return value.map(serializeValue)
	if (value && typeof value === 'object') {
		return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, serializeValue(inner)]))
	}
	return value
}

export type PlainDoc = { id: string } & Record<string, unknown>

// Admin e-mail addresses (createdByAdmin / updatedByAdmin) never leave the server: tool output exposes
// only whether the record was written by the assistant.
export const serializeDoc = (snap: DocumentSnapshot, config: Pick<Config, 'assistantAdminId'>): PlainDoc => {
	const { createdByAdmin, updatedByAdmin: _updatedByAdmin, ...rest } = serializeValue(snap.data() ?? {}) as Record<string, unknown>
	return {
		...rest,
		...(createdByAdmin === undefined ? {} : { createdByAssistant: createdByAdmin === config.assistantAdminId }),
		id: snap.id,
	}
}

// A reference-or-string id field (seriesId, techniqueId) → plain string id, or undefined.
export const idOf = (value: unknown): string | undefined => {
	if (value instanceof DocumentReference) return value.id
	return typeof value === 'string' && value ? value : undefined
}
