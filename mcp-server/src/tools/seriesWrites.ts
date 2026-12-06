import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { FieldValue, type DocumentSnapshot, type Firestore } from 'firebase-admin/firestore'
import { z } from 'zod'
import { SLUG_PATTERN, toSlug } from '../backoffice.js'
import { appendAudit } from '../audit.js'
import { issueConfirmation, normalizePayload, spendConfirmation, verifyConfirmation } from '../confirmations.js'
import { isDryRun, type Config } from '../config.js'
import { RefusalError, ok, refuse, runTool, warn, type ToolResult, type ToolWarning } from '../errors.js'
import { getDb } from '../firebase.js'
import { backofficeUrl } from '../links.js'
import { idOf } from '../serialize.js'
import { checkPageStatus } from '../site.js'
import { validateSeries, type SeriesInput } from '../validation/series.js'
import { BATCH_LIMIT, CONFIRMATION_TOKEN_FIELD, chunkOps, commitInChunks, printable, stampCreate, stampUpdate, type WriteOp } from '../writes.js'

const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true } as const
const DRY_RUN_FIELD = z.boolean().optional().describe('Validate and report what would be written, without writing. Always true when the server runs with DRY_RUN=true.')
const EN_PAIRS = [['name', 'nameEn'], ['description', 'descriptionEn'], ['intro', 'introEn']] as const

const validationRefusal = (errors: { field: string; problem: string }[]) =>
	new RefusalError(refuse('VALIDATION_FAILED', {
		reason: `Invalid or missing fields: ${errors.map((e) => `${e.field} ${e.problem}`).join('; ')}.`,
		howToProceed: 'Fix the listed fields and call the tool again.',
		details: { fields: errors },
	}))

const dryRunReason = (config: Config, perCall?: boolean): string =>
	config.dryRun ? 'The server runs with DRY_RUN=true.' : perCall ? 'dryRun: true was requested for this call.' : ''

// Unlike artworks, the backoffice does not check series slug uniqueness, but a duplicate breaks the site build.
const assertSeriesSlugFree = async (db: Firestore, slug: string, excludeId?: string): Promise<void> => {
	if (!SLUG_PATTERN.test(slug)) throw new RefusalError(refuse('SLUG_INVALID', { reason: `"${slug}" is not a valid slug: only lowercase letters, digits and single hyphens (e.g. "dee-del-bosco").` }))
	const other = (await db.collection('series').where('slug', '==', slug).limit(3).get()).docs.find((d) => d.id !== excludeId)
	if (other) {
		throw new RefusalError(refuse('SLUG_TAKEN', {
			reason: `The slug "${slug}" is already used by the series "${other.get('name')}" (${other.id}). Duplicate slugs make the site build fail.`,
			details: { existing: { id: other.id, name: other.get('name') } },
		}))
	}
}

// Artworks linked to a series: seriesId is a DocumentReference on current data, a plain string on older documents.
const linkedArtworks = async (db: Firestore, seriesId: string): Promise<Map<string, DocumentSnapshot>> => {
	const [asRef, asString] = await Promise.all([
		db.collection('artworks').where('seriesId', '==', db.collection('series').doc(seriesId)).get(),
		db.collection('artworks').where('seriesId', '==', seriesId).get(),
	])
	return new Map([...asRef.docs, ...asString.docs].map((d) => [d.id, d]))
}

const loadSeries = async (db: Firestore, id: string): Promise<DocumentSnapshot> => {
	const snap = await db.collection('series').doc(id).get()
	if (!snap.exists) throw new RefusalError(refuse('NOT_FOUND', { reason: `No series with id "${id}".` }))
	return snap
}

const seriesText = (description: string) => z.string().nullable().optional().describe(description)

export const registerSeriesWriteTools = (server: McpServer, config: Config): void => {
	server.registerTool(
		'create_series',
		{
			title: 'Create a series',
			description:
				'Creates a series exactly like the backoffice form: name required, slug derived from the name if empty (and checked unique: the backoffice does not, but a duplicate breaks the site build), order defaults to 0, and the series ALWAYS starts unpublished. `description` is SHORT text (one paragraph: cards, hero, meta description, aim for under 160 characters); `intro` is the LONG text for the series page, paragraphs separated by a blank line, any notice such as the fan-art disclaimer as the last paragraph. There is no cover image: the cover is the featured artwork. Link artworks afterwards with set_series_artworks.',
			inputSchema: {
				name: z.string().optional().describe('Italian name'),
				nameEn: z.string().optional(),
				slug: z.string().optional().describe('Lowercase letters, digits, single hyphens; empty = derived from the name'),
				description: z.string().optional().describe('SHORT description, one paragraph'),
				descriptionEn: z.string().optional(),
				intro: z.string().optional().describe('LONG introduction, paragraphs separated by a blank line'),
				introEn: z.string().optional(),
				order: z.number().optional().describe('Lower numbers appear first; default 0'),
				published: z.boolean().optional().describe('NOT ACCEPTED here: a new series always starts unpublished. Listed only so that passing it is refused explicitly instead of ignored.'),
				dryRun: DRY_RUN_FIELD,
				confirmationToken: CONFIRMATION_TOKEN_FIELD,
			},
			annotations: WRITE,
		},
		runTool(async (args: SeriesInput & { dryRun?: boolean; confirmationToken?: string }): Promise<ToolResult<unknown>> => {
			const db = getDb(config)
			const dry = isDryRun(config, args.dryRun)
			const payload = normalizePayload(args)
			const gate = dry ? undefined : verifyConfirmation('create_series', payload, args.confirmationToken)
			const { dryRun: _dryRun, confirmationToken: _token, slug: requestedSlug, ...fields } = args

			const { errors, clean } = validateSeries(fields, 'create')
			if (errors.length > 0) throw validationRefusal(errors)

			const name = String(clean.set.name)
			const slug = (requestedSlug ?? '').trim() || toSlug(name)
			if (!(requestedSlug ?? '').trim()) clean.adjustments.push({ field: 'slug', value: slug, reason: 'No slug given: derived from the name, like the backoffice does.' })
			if (slug === '') throw validationRefusal([{ field: 'slug', problem: 'cannot be derived from the name: give a slug explicitly' }])
			await assertSeriesSlugFree(db, slug)

			const data = { ...clean.set, slug, published: false, ...stampCreate(config) }
			const sideEffects = ['Creates 1 document in series, UNPUBLISHED: it does not appear on the site until it is published and has at least one artwork.']

			if (dry) {
				appendAudit(config, { tool: 'create_series', input: args, dryRun: true, documentIds: [], result: 'ok' })
				const confirmation = issueConfirmation('create_series', payload, {}, config.confirmationTtlSeconds)
				return ok({ dryRun: true, dryRunBecause: dryRunReason(config, args.dryRun), wouldWrite: { collection: 'series', id: `DRYRUN:${slug}`, data: printable(data, config.assistantAdminId) }, adjustments: clean.adjustments, notes: clean.notes, sideEffects, ...confirmation })
			}

			if (gate) spendConfirmation(gate.token)
			const ref = db.collection('series').doc()
			await ref.set(data)
			appendAudit(config, { tool: 'create_series', input: args, dryRun: false, documentIds: [ref.id], result: 'ok' })
			return ok({ id: ref.id, slug, published: false, backofficeUrl: backofficeUrl(config, 'series', ref.id), adjustments: clean.adjustments, notes: clean.notes })
		}),
	)

	server.registerTool(
		'update_series',
		{
			title: 'Update a series (partial)',
			description:
				'Changes only the fields you pass. Rules: the slug of a series that is published, or whose page is live on the public site, can NOT be changed (SLUG_CHANGE_ON_PUBLISHED; if the site cannot be reached the change is refused too, SLUG_STATUS_UNKNOWN). Pass null (or "") to remove an optional field. `published: true` is allowed ONLY when David explicitly asks to publish; it returns warnings (not refusals) when the series has no artworks (its page is noindex and left out of lists and the sitemap) or when English fields are missing where the Italian exists (the /en page is noindex and loses its hreflang pair). Featured artwork and artwork membership have their own tools.',
			inputSchema: {
				id: z.string().describe('Series id'),
				name: z.string().optional(),
				nameEn: seriesText('English name; null removes it'),
				slug: z.string().optional(),
				description: seriesText('SHORT description, one paragraph; null removes it'),
				descriptionEn: seriesText('English short description'),
				intro: seriesText('LONG introduction, paragraphs separated by a blank line'),
				introEn: seriesText('English long introduction'),
				order: z.number().optional(),
				published: z.boolean().optional().describe('Only when David explicitly asks to publish (or unpublish) the series'),
				dryRun: DRY_RUN_FIELD,
				confirmationToken: CONFIRMATION_TOKEN_FIELD,
			},
			annotations: WRITE,
		},
		runTool(async (args: SeriesInput & { id: string; dryRun?: boolean; confirmationToken?: string }): Promise<ToolResult<unknown>> => {
			const db = getDb(config)
			const dry = isDryRun(config, args.dryRun)
			const payload = normalizePayload(args)
			const gate = dry ? undefined : verifyConfirmation('update_series', payload, args.confirmationToken)
			const { id, dryRun: _dryRun, confirmationToken: _token, slug: requestedSlug, ...fields } = args

			const snap = await loadSeries(db, id)
			const currentSlug = String(snap.get('slug'))
			const { errors, clean } = validateSeries(fields, 'update')
			if (errors.length > 0) throw validationRefusal(errors)

			// D7: published content keeps its slug. For series both signals count: the flag and the live page.
			const newSlug = requestedSlug === undefined ? undefined : requestedSlug.trim()
			if (newSlug !== undefined && newSlug !== currentSlug) {
				if (snap.get('published') === true) {
					throw new RefusalError(refuse('SLUG_CHANGE_ON_PUBLISHED', { reason: `The series "${snap.get('name')}" is published. Its slug is part of the public URL (/it/series/${currentSlug}): changing it breaks links already shared and indexed, and needs a 301 redirect in the site repo.` }))
				}
				const status = await checkPageStatus(config, 'series', currentSlug)
				if (status === 'live') throw new RefusalError(refuse('SLUG_CHANGE_ON_PUBLISHED', { reason: `The page /it/series/${currentSlug} is still live on the public site (the series was unpublished but the site has not been rebuilt). Changing the slug breaks links already shared and indexed, and needs a 301 redirect in the site repo.` }))
				if (status === 'unknown') throw new RefusalError(refuse('SLUG_STATUS_UNKNOWN'))
				await assertSeriesSlugFree(db, newSlug, id)
				clean.set.slug = newSlug
			}

			const current = snap.data() ?? {}
			const changes: { field: string; from: unknown; to: unknown }[] = []
			for (const [key, value] of Object.entries(clean.set)) if (JSON.stringify(current[key] ?? null) !== JSON.stringify(value)) changes.push({ field: key, from: current[key] ?? null, to: value })
			for (const key of clean.unset) if (current[key] !== undefined) changes.push({ field: key, from: current[key], to: '(removed)' })
			if (changes.length === 0) return ok({ id, changed: false, note: 'Nothing to change: the series already has these values.' })

			// Warnings about publishing are computed on the RESULTING state.
			const warnings: ToolWarning[] = []
			const sideEffects = [`Updates ${changes.length} field(s) of series "${snap.get('name')}" (${id}).`]
			if (clean.set.published === true && current.published !== true) {
				const count = (await linkedArtworks(db, id)).size
				if (count === 0) warnings.push(warn('SERIES_EMPTY_ON_PUBLISH'))
				const resulting = (key: string) => (clean.unset.includes(key) ? undefined : (clean.set[key] ?? current[key]))
				const missing = EN_PAIRS.filter(([it, en]) => resulting(it) && !resulting(en)).map(([, en]) => en)
				if (missing.length > 0) warnings.push(warn('SERIES_MISSING_EN', { reason: `Missing English fields: ${missing.join(', ')}. The /en page becomes noindex and loses its hreflang pair.` }))
				sideEffects.push('Publishing: the series goes live at the next Publish of the site.')
			}
			if (clean.set.published === false && current.published === true) sideEffects.push('Unpublishing: the series disappears from the site at the next Publish.')

			const update: Record<string, unknown> = { ...clean.set, ...stampUpdate(config) }
			for (const key of clean.unset) update[key] = FieldValue.delete()

			if (dry) {
				appendAudit(config, { tool: 'update_series', input: args, dryRun: true, documentIds: [id], result: 'ok' })
				const confirmation = issueConfirmation('update_series', payload, {}, config.confirmationTtlSeconds)
				return ok({ dryRun: true, dryRunBecause: dryRunReason(config, args.dryRun), id, wouldChange: changes, notes: clean.notes, sideEffects, ...confirmation }, warnings)
			}

			if (gate) spendConfirmation(gate.token)
			await snap.ref.update(update)
			appendAudit(config, { tool: 'update_series', input: args, dryRun: false, documentIds: [id], result: 'ok' })
			return ok({ id, changed: true, changes, notes: clean.notes, backofficeUrl: backofficeUrl(config, 'series', id) }, warnings)
		}),
	)

	server.registerTool(
		'set_series_artworks',
		{
			title: 'Link / unlink artworks of a series',
			description:
				'Adds and/or removes artworks of a series, writing only the differences (artworks.seriesId as a DocumentReference, deleteField() to unlink; batches of at most 500). An artwork belongs to ONE series: adding one that is already in another series MOVES it, and needs `confirmMoveFromOtherSeries: true` (otherwise NEEDS_CONFIRMATION lists each artwork and its current series). Like the backoffice modal, an artwork leaving a series that had it as featured artwork clears that series\' featuredArtworkId; the same happens when you remove this series\' own featured artwork (FEATURED_REMOVED warning).',
			inputSchema: {
				seriesId: z.string(),
				add: z.array(z.string()).optional().describe('Artwork ids to link to the series'),
				remove: z.array(z.string()).optional().describe('Artwork ids to unlink from the series'),
				confirmMoveFromOtherSeries: z.boolean().optional().describe('Set only after David confirmed moving artworks out of their current series'),
				dryRun: DRY_RUN_FIELD,
				confirmationToken: CONFIRMATION_TOKEN_FIELD,
			},
			annotations: WRITE,
		},
		runTool(async (args: { seriesId: string; add?: string[]; remove?: string[]; confirmMoveFromOtherSeries?: boolean; dryRun?: boolean; confirmationToken?: string }): Promise<ToolResult<unknown>> => {
			const db = getDb(config)
			const dry = isDryRun(config, args.dryRun)
			const payload = normalizePayload(args)
			const gate = dry ? undefined : verifyConfirmation('set_series_artworks', payload, args.confirmationToken)

			const series = await loadSeries(db, args.seriesId)
			const add = [...new Set((args.add ?? []).map((id) => id.trim()).filter(Boolean))]
			const remove = [...new Set((args.remove ?? []).map((id) => id.trim()).filter(Boolean))]
			if (add.length === 0 && remove.length === 0) throw validationRefusal([{ field: 'add / remove', problem: 'at least one artwork id is needed' }])
			const both = add.filter((id) => remove.includes(id))
			if (both.length > 0) throw validationRefusal([{ field: 'add / remove', problem: `the same artwork cannot be added and removed: ${both.join(', ')}` }])

			const linked = await linkedArtworks(db, args.seriesId)
			const snaps = new Map((await Promise.all([...add, ...remove].map((id) => db.collection('artworks').doc(id).get()))).map((s) => [s.id, s]))
			const missing = [...snaps.values()].filter((s) => !s.exists).map((s) => s.id)
			if (missing.length > 0) throw validationRefusal([{ field: 'add / remove', problem: `unknown artwork id(s): ${missing.join(', ')}` }])

			const toAdd = add.filter((id) => !linked.has(id))
			const toRemove = remove.filter((id) => linked.has(id))
			const alreadyIn = add.filter((id) => linked.has(id))
			const notInSeries = remove.filter((id) => !linked.has(id))

			// Artworks that currently sit in ANOTHER series would be moved.
			const moves = toAdd.flatMap((id) => {
				const from = idOf(snaps.get(id)?.get('seriesId'))
				return from && from !== args.seriesId ? [{ artworkId: id, title: String(snaps.get(id)?.get('title') ?? ''), fromSeriesId: from }] : []
			})
			const fromNames = new Map<string, string>()
			for (const fromId of new Set(moves.map((m) => m.fromSeriesId))) fromNames.set(fromId, String((await db.collection('series').doc(fromId).get()).get('name') ?? fromId))
			if (moves.length > 0 && !args.confirmMoveFromOtherSeries) {
				throw new RefusalError(refuse('NEEDS_CONFIRMATION', {
					reason: `${moves.length} artwork(s) already belong to another series (an artwork belongs to one series only), so adding them moves them: ${moves.map((m) => `"${m.title}" (now in "${fromNames.get(m.fromSeriesId)}")`).join('; ')}.`,
					howToProceed: 'If David confirms, call set_series_artworks again with confirmMoveFromOtherSeries: true.',
					details: { moves: moves.map((m) => ({ ...m, fromSeriesName: fromNames.get(m.fromSeriesId) ?? null })) },
				}))
			}

			if (toAdd.length === 0 && toRemove.length === 0) return ok({ seriesId: args.seriesId, changed: false, alreadyInSeries: alreadyIn, notInSeries, note: 'Nothing to change.' })

			// Series whose featuredArtworkId must be cleared because that artwork is leaving them.
			const warnings: ToolWarning[] = []
			const seriesToClear = new Map<string, string>() // seriesId → artwork id that leaves
			const consider = async (fromSeriesId: string, artworkId: string) => {
				if (seriesToClear.has(fromSeriesId)) return
				const doc = fromSeriesId === args.seriesId ? series : await db.collection('series').doc(fromSeriesId).get()
				if (idOf(doc.get('featuredArtworkId')) === artworkId) {
					seriesToClear.set(fromSeriesId, artworkId)
					warnings.push(warn('FEATURED_REMOVED', { reason: `"${snaps.get(artworkId)?.get('title')}" was the featured artwork of the series "${doc.get('name')}"; that setting is cleared (the site falls back to the first artwork in chronological order).` }))
				}
			}
			for (const m of moves) await consider(m.fromSeriesId, m.artworkId)
			for (const id of toRemove) await consider(args.seriesId, id)

			const ops: WriteOp[] = [
				...toAdd.map((id) => ({ ref: db.collection('artworks').doc(id), data: { seriesId: db.collection('series').doc(args.seriesId), ...stampUpdate(config) } })),
				...toRemove.map((id) => ({ ref: db.collection('artworks').doc(id), data: { seriesId: FieldValue.delete(), ...stampUpdate(config) } })),
				...[...seriesToClear.keys()].map((sid) => ({ ref: db.collection('series').doc(sid), data: { featuredArtworkId: FieldValue.delete(), ...stampUpdate(config) } })),
			]
			const batches = chunkOps(ops, BATCH_LIMIT).length
			const summary = { added: toAdd, removed: toRemove, moved: moves.map((m) => ({ ...m, fromSeriesName: fromNames.get(m.fromSeriesId) ?? null })), alreadyInSeries: alreadyIn, notInSeries, clearsFeaturedOfSeries: [...seriesToClear.keys()] }

			if (dry) {
				appendAudit(config, { tool: 'set_series_artworks', input: args, dryRun: true, documentIds: ops.map((o) => o.ref.id), result: 'ok' })
				const confirmation = issueConfirmation('set_series_artworks', payload, {}, config.confirmationTtlSeconds)
				return ok({ dryRun: true, dryRunBecause: dryRunReason(config, args.dryRun), series: { id: series.id, name: series.get('name') }, wouldChange: summary, writes: ops.length, batches, sideEffects: [`Writes ${ops.length} document update(s) in ${batches} batch(es) (only the differences).`], ...confirmation }, warnings)
			}

			if (gate) spendConfirmation(gate.token)
			try {
				await commitInChunks(db, ops)
			} catch (error) {
				appendAudit(config, { tool: 'set_series_artworks', input: args, dryRun: false, documentIds: ops.map((o) => o.ref.id), result: 'error' })
				throw error
			}
			appendAudit(config, { tool: 'set_series_artworks', input: args, dryRun: false, documentIds: ops.map((o) => o.ref.id), result: 'ok' })
			return ok({ seriesId: args.seriesId, changed: true, ...summary, writes: ops.length, batches, backofficeUrl: backofficeUrl(config, 'series', args.seriesId) }, warnings)
		}),
	)

	server.registerTool(
		'set_featured_artwork',
		{
			title: 'Set the featured artwork of a series',
			description:
				'Sets the series\' featuredArtworkId (a plain string id; the series cover on the site). The artwork must already be linked to the series, otherwise FEATURED_NOT_IN_SERIES. Pass `artworkId: null` to clear it (the site then uses the first artwork in chronological order).',
			inputSchema: {
				seriesId: z.string(),
				artworkId: z.string().nullable().describe('Artwork id, or null to clear'),
				dryRun: DRY_RUN_FIELD,
				confirmationToken: CONFIRMATION_TOKEN_FIELD,
			},
			annotations: WRITE,
		},
		runTool(async (args: { seriesId: string; artworkId: string | null; dryRun?: boolean; confirmationToken?: string }): Promise<ToolResult<unknown>> => {
			const db = getDb(config)
			const dry = isDryRun(config, args.dryRun)
			const payload = normalizePayload(args)
			const gate = dry ? undefined : verifyConfirmation('set_featured_artwork', payload, args.confirmationToken)

			const series = await loadSeries(db, args.seriesId)
			const currentFeatured = idOf(series.get('featuredArtworkId')) ?? null
			let title: string | null = null
			if (args.artworkId !== null) {
				const artwork = await db.collection('artworks').doc(args.artworkId).get()
				if (!artwork.exists) throw new RefusalError(refuse('NOT_FOUND', { reason: `No artwork with id "${args.artworkId}".` }))
				if (idOf(artwork.get('seriesId')) !== args.seriesId) {
					throw new RefusalError(refuse('FEATURED_NOT_IN_SERIES', { reason: `"${artwork.get('title')}" is not linked to the series "${series.get('name')}", so it cannot be its featured artwork.` }))
				}
				title = String(artwork.get('title'))
			}
			if (currentFeatured === args.artworkId) return ok({ seriesId: args.seriesId, changed: false, note: 'This is already the featured artwork.' })

			const update = { featuredArtworkId: args.artworkId === null ? FieldValue.delete() : args.artworkId, ...stampUpdate(config) }
			const change = { field: 'featuredArtworkId', from: currentFeatured, to: args.artworkId === null ? '(removed)' : args.artworkId, toTitle: title }

			if (dry) {
				appendAudit(config, { tool: 'set_featured_artwork', input: args, dryRun: true, documentIds: [args.seriesId], result: 'ok' })
				const confirmation = issueConfirmation('set_featured_artwork', payload, {}, config.confirmationTtlSeconds)
				return ok({ dryRun: true, dryRunBecause: dryRunReason(config, args.dryRun), series: { id: series.id, name: series.get('name') }, wouldChange: change, sideEffects: ['Updates 1 field of the series; it changes the series cover on the site at the next Publish.'], ...confirmation })
			}

			if (gate) spendConfirmation(gate.token)
			await series.ref.update(update)
			appendAudit(config, { tool: 'set_featured_artwork', input: args, dryRun: false, documentIds: [args.seriesId], result: 'ok' })
			return ok({ seriesId: args.seriesId, changed: true, change, backofficeUrl: backofficeUrl(config, 'series', args.seriesId) })
		}),
	)
}
