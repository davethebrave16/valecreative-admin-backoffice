import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { FieldValue, type DocumentData, type DocumentReference, type DocumentSnapshot, type Firestore, type UpdateData } from 'firebase-admin/firestore'
import { z } from 'zod'
import { SLUG_PATTERN, toSlug, type ArtworkAvailability } from '../backoffice.js'
import { appendAudit } from '../audit.js'
import { isDryRun, type Config } from '../config.js'
import { RefusalError, ok, refuse, runTool, warn, type ToolResult, type ToolWarning } from '../errors.js'
import { getDb } from '../firebase.js'
import { backofficeUrl } from '../links.js'
import { idOf, serializeDoc } from '../serialize.js'
import { checkPageStatus } from '../site.js'
import { AVAILABILITIES, COVER_ALT_MAX_LENGTH, ORIGINS, validateArtwork, type ArtworkInput, type FieldError } from '../validation/artwork.js'
import { issueConfirmation, normalizePayload, spendConfirmation, verifyConfirmation } from '../confirmations.js'
import { CONFIRMATION_TOKEN_FIELD, dryRunArtworkId, parseDryRunArtworkId, printable, stampCreate, stampUpdate } from '../writes.js'
import { registerImageAttachTool } from './images.js'

const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true } as const
const DRY_RUN_FIELD = z.boolean().optional().describe('Validate and report what would be written, without writing. Always true when the server runs with DRY_RUN=true.')

const text = (description: string) => z.string().optional().describe(description)
// Fields shared by create and update. Everything is optional at the schema level so a missing/invalid field
// comes back as ONE structured VALIDATION_FAILED listing every problem, not as a protocol error.
const artworkFields = {
	title: text('Italian title'),
	titleEn: text('English title (optional)'),
	slug: text('URL slug: lowercase letters, digits, single hyphens. Empty on create = derived from the title.'),
	year: z.number().optional().describe('Year of the work; defaults to the current year on create'),
	techniqueId: text('Technique id (see list_taxonomies)'),
	categoryIds: z.array(z.string()).optional().describe('Category ids, at least one on create (see list_taxonomies)'),
	origin: z.enum(ORIGINS).optional(),
	availability: z.enum(AVAILABILITIES).optional(),
	featured: z.boolean().optional().describe('Show in the homepage featured section'),
	isHero: z.boolean().optional().describe('NOT ACCEPTED: listed only so that passing it is refused explicitly instead of ignored'),
	isIntro: z.boolean().optional().describe('NOT ACCEPTED: listed only so that passing it is refused explicitly instead of ignored'),
	showOnAboutPage: z.boolean().optional().describe('NOT ACCEPTED: listed only so that passing it is refused explicitly instead of ignored'),
	dimensions: z.object({ height: z.number(), width: z.number(), unit: z.string().optional() }).nullable().optional().describe('Height × width, unit defaults to cm. null removes it (update).'),
	support: z.string().nullable().optional().describe('e.g. tela, carta, tavola'),
	description: z.string().nullable().optional().describe('Italian description'),
	descriptionEn: z.string().nullable().optional().describe('English description'),
	price: z.number().nullable().optional().describe('Only with availability "for_sale". null removes it (update).'),
	seriesId: z.string().nullable().optional().describe('Series id; null removes the artwork from its series (update).'),
}
const updatableTitleEn = z.string().nullable().optional().describe('English title; null removes it')

const validationRefusal = (errors: FieldError[]) =>
	new RefusalError(
		refuse('VALIDATION_FAILED', {
			reason: `Invalid or missing fields: ${errors.map((e) => `${e.field} ${e.problem}`).join('; ')}.`,
			howToProceed: 'Fix the listed fields and call the tool again.',
			details: { fields: errors },
		}),
	)

const refFor = (db: Firestore, collection: 'techniques' | 'series', id: string): DocumentReference => db.collection(collection).doc(id)

// Checks that every referenced taxonomy document exists; returns one error per missing reference.
const checkReferences = async (db: Firestore, input: { techniqueId?: string; categoryIds?: string[]; seriesId?: string }): Promise<FieldError[]> => {
	const errors: FieldError[] = []
	const checks: Promise<void>[] = []
	const verify = (collection: string, id: string, field: string) =>
		checks.push(db.collection(collection).doc(id).get().then((snap) => { if (!snap.exists) errors.push({ field, problem: `"${id}" does not exist in ${collection}` }) }))
	if (input.techniqueId) verify('techniques', input.techniqueId, 'techniqueId')
	for (const id of input.categoryIds ?? []) verify('categories', id, 'categoryIds')
	if (input.seriesId) verify('series', input.seriesId, 'seriesId')
	await Promise.all(checks)
	return errors
}

const artworkBySlug = async (db: Firestore, slug: string, excludeId?: string): Promise<DocumentSnapshot | undefined> => {
	const snap = await db.collection('artworks').where('slug', '==', slug).limit(3).get()
	return snap.docs.find((d) => d.id !== excludeId)
}

const assertSlugFree = async (db: Firestore, slug: string, excludeId?: string): Promise<void> => {
	if (!SLUG_PATTERN.test(slug)) throw new RefusalError(refuse('SLUG_INVALID', { reason: `"${slug}" is not a valid slug: only lowercase letters, digits and single hyphens (e.g. "luna-nel-bosco").` }))
	const other = await artworkBySlug(db, slug, excludeId)
	if (other) {
		throw new RefusalError(
			refuse('SLUG_TAKEN', {
				reason: `The slug "${slug}" is already used by the artwork "${other.get('title')}" (${other.id}). Duplicate slugs make the site build fail.`,
				details: { existing: { id: other.id, title: other.get('title') } },
			}),
		)
	}
}

const dryRunReason = (config: Config, perCall?: boolean): string =>
	config.dryRun ? 'The server runs with DRY_RUN=true.' : perCall ? 'dryRun: true was requested for this call.' : ''

export const registerArtworkWriteTools = (server: McpServer, config: Config): void => {
	server.registerTool(
		'create_artwork',
		{
			title: 'Create an artwork (without images)',
			description:
				'Creates an artwork document exactly as the backoffice create form does: required title, techniqueId, categoryIds (≥1), origin, availability; year defaults to the current year; featured/isHero/isIntro/showOnAboutPage start false (the three single-artwork flags can never be set here); galleryPosition/featuredPosition are not set (new artworks sort last); empty optional fields are omitted. Images are added afterwards with import_image_from_drive + attach_artwork_image. NOTE: artworks have no draft state, so the new artwork goes live at the next Publish.',
			inputSchema: { ...artworkFields, dryRun: DRY_RUN_FIELD, confirmationToken: CONFIRMATION_TOKEN_FIELD },
			annotations: WRITE,
		},
		runTool(async (args: ArtworkInput & { dryRun?: boolean; confirmationToken?: string }): Promise<ToolResult<unknown>> => {
			const db = getDb(config)
			const dry = isDryRun(config, args.dryRun)
			const { dryRun: _dryRun, confirmationToken, slug: requestedSlug, ...fields } = args
			const payload = normalizePayload(args)
			const gate = dry ? undefined : verifyConfirmation('create_artwork', payload, confirmationToken)

			const { errors, clean } = validateArtwork(fields, 'create', { currentYear: new Date().getFullYear() })
			if (errors.length > 0) throw validationRefusal(errors)

			const title = String(clean.set.title)
			const slug = (requestedSlug ?? '').trim() || toSlug(title)
			if (!(requestedSlug ?? '').trim()) {
				clean.adjustments.push({ field: 'slug', value: slug, reason: 'No slug given: derived from the title, like the backoffice does.' })
			}
			if (slug === '') throw validationRefusal([{ field: 'slug', problem: 'cannot be derived from the title: give a slug explicitly' }])

			const refErrors = await checkReferences(db, { techniqueId: clean.set.techniqueId as string, categoryIds: clean.set.categoryIds as string[], seriesId: clean.set.seriesId as string | undefined })
			if (refErrors.length > 0) throw validationRefusal(refErrors)
			await assertSlugFree(db, slug)

			// Similar title (not the same slug): flag it, it may be the same work uploaded twice.
			const warnings: ToolWarning[] = []
			const all = await db.collection('artworks').select('title', 'slug').get()
			const similar = all.docs.find((d) => toSlug(String(d.get('title') ?? '')) === toSlug(title))
			if (similar) {
				warnings.push(warn('POSSIBLE_DUPLICATE', { reason: `An artwork with the same title already exists: "${similar.get('title')}" (slug ${similar.get('slug')}, id ${similar.id}).`, howToProceed: 'Check that this is not the same work before publishing; if it is, delete the new record in the backoffice.' }))
			}
			warnings.push(warn('PUBLISH_INCLUDES_NEW_CONTENT'))

			const { techniqueId, seriesId, ...rest } = clean.set
			const data = {
				...rest,
				slug,
				techniqueId: refFor(db, 'techniques', String(techniqueId)),
				...(seriesId ? { seriesId: refFor(db, 'series', String(seriesId)) } : {}),
				featured: rest.featured === true,
				isHero: false,
				isIntro: false,
				showOnAboutPage: false,
				...stampCreate(config),
			}
			if (rest.featured === undefined) clean.adjustments.push({ field: 'featured / isHero / isIntro / showOnAboutPage', value: false, reason: 'Left off, like the backoffice default. The assistant never sets the homepage hero/intro or about-page flags.' })

			if (dry) {
				appendAudit(config, { tool: 'create_artwork', input: args, dryRun: true, documentIds: [], result: 'ok' })
				const confirmation = issueConfirmation('create_artwork', payload, {}, config.confirmationTtlSeconds)
				return ok({ dryRun: true, dryRunBecause: dryRunReason(config, args.dryRun), wouldWrite: { collection: 'artworks', id: dryRunArtworkId(slug), data: printable(data, config.assistantAdminId) }, adjustments: clean.adjustments, sideEffects: ['Creates 1 document in artworks (no images yet).', 'Artworks have no draft state: it goes live at the next Publish.'], ...confirmation }, warnings)
			}

			if (gate) spendConfirmation(gate.token)
			const ref = db.collection('artworks').doc()
			await ref.set(data)
			appendAudit(config, { tool: 'create_artwork', input: args, dryRun: false, documentIds: [ref.id], result: 'ok' })
			return ok({ id: ref.id, slug, backofficeUrl: backofficeUrl(config, 'artworks', ref.id), adjustments: clean.adjustments }, warnings)
		}),
	)

	server.registerTool(
		'update_artwork',
		{
			title: 'Update an artwork (partial)',
			description:
				'Changes only the fields you pass (same validation as create). Rules: the slug of an artwork that is already live on the public site can NOT be changed (SLUG_CHANGE_ON_PUBLISHED; if the site cannot be reached the change is refused too, SLUG_STATUS_UNKNOWN). Moving an artwork from one series to another needs `confirmMoveFromSeries: true` (otherwise NEEDS_CONFIRMATION names the current series). Pass null (or "") to remove an optional field. Cannot change image files (use attach_artwork_image) or the hero/intro/about-page flags. The one image field it edits is the alt text of the existing cover, with `coverAlt`: a single Italian sentence describing what is visible (NO_COVER_IMAGE if the artwork has no cover; gallery images are not covered).',
			inputSchema: {
				id: z.string().describe('Artwork id'),
				...artworkFields,
				titleEn: updatableTitleEn,
				coverAlt: z.string().optional().describe(`Alt text of the existing cover image: a single Italian sentence describing what is visible, at most ${COVER_ALT_MAX_LENGTH} characters. Cannot be empty.`),
				confirmMoveFromSeries: z.boolean().optional().describe('Set only after David confirmed moving the artwork out of its current series'),
				dryRun: DRY_RUN_FIELD,
				confirmationToken: CONFIRMATION_TOKEN_FIELD,
			},
			annotations: WRITE,
		},
		runTool(async (args: ArtworkInput & { id: string; confirmMoveFromSeries?: boolean; dryRun?: boolean; confirmationToken?: string }): Promise<ToolResult<unknown>> => {
			const db = getDb(config)
			const dry = isDryRun(config, args.dryRun)
			const { id, dryRun: _dryRun, confirmationToken, confirmMoveFromSeries, slug: requestedSlug, ...fields } = args
			const payload = normalizePayload(args)
			const gate = dry ? undefined : verifyConfirmation('update_artwork', payload, confirmationToken)

			if (parseDryRunArtworkId(id)) throw validationRefusal([{ field: 'id', problem: 'is a placeholder from a dry-run create_artwork: there is no real artwork yet' }])
			const snap = await db.collection('artworks').doc(id).get()
			if (!snap.exists) throw new RefusalError(refuse('NOT_FOUND', { reason: `No artwork with id "${id}".` }))
			const currentSlug = String(snap.get('slug'))

			const { errors, clean } = validateArtwork(fields, 'update', { currentYear: new Date().getFullYear(), currentAvailability: snap.get('availability') as ArtworkAvailability })
			if (errors.length > 0) throw validationRefusal(errors)

			const cover = snap.get('coverImage') as { original?: string; alt?: string } | undefined
			if (clean.coverAlt !== undefined && !cover?.original) throw new RefusalError(refuse('NO_COVER_IMAGE'))

			// D7: the slug of live content is frozen. Artworks have no `published` flag, so "live" = the page exists.
			const newSlug = requestedSlug === undefined ? undefined : requestedSlug.trim()
			if (newSlug !== undefined && newSlug !== currentSlug) {
				const status = await checkPageStatus(config, 'works', currentSlug)
				if (status === 'live') {
					throw new RefusalError(refuse('SLUG_CHANGE_ON_PUBLISHED', {
						reason: `"${currentSlug}" is already live on the public site (/it/works/${currentSlug}). Changing the slug breaks links already shared and indexed, and needs a 301 redirect in the site repo.`,
					}))
				}
				if (status === 'unknown') throw new RefusalError(refuse('SLUG_STATUS_UNKNOWN'))
				await assertSlugFree(db, newSlug, id)
				clean.set.slug = newSlug
			}

			const refErrors = await checkReferences(db, { techniqueId: clean.set.techniqueId as string | undefined, categoryIds: clean.set.categoryIds as string[] | undefined, seriesId: clean.set.seriesId as string | undefined })
			if (refErrors.length > 0) throw validationRefusal(refErrors)

			// Series change: moving between series needs confirmation; leaving a series clears its stale cover.
			const warnings: ToolWarning[] = []
			const currentSeriesId = idOf(snap.get('seriesId'))
			const newSeriesId = clean.set.seriesId as string | undefined
			const leavingSeriesId = clean.unset.includes('seriesId') ? currentSeriesId : newSeriesId && currentSeriesId && newSeriesId !== currentSeriesId ? currentSeriesId : undefined
			if (newSeriesId && currentSeriesId && newSeriesId !== currentSeriesId && !confirmMoveFromSeries) {
				const current = await db.collection('series').doc(currentSeriesId).get()
				throw new RefusalError(refuse('NEEDS_CONFIRMATION', {
					reason: `This artwork is already in the series "${current.get('name') ?? currentSeriesId}" (an artwork belongs to one series only). Moving it removes it from that series.`,
					howToProceed: 'If David confirms, call update_artwork again with confirmMoveFromSeries: true.',
					details: { currentSeries: { id: currentSeriesId, name: current.get('name') ?? null }, newSeriesId },
				}))
			}
			if (newSeriesId === currentSeriesId) delete clean.set.seriesId

			// What actually changes.
			const current = serializeDoc(snap, config) as Record<string, unknown>
			const plainNew = (key: string) => clean.set[key]
			const changes: { field: string; from: unknown; to: unknown }[] = []
			for (const key of Object.keys(clean.set)) {
				if (JSON.stringify(current[key] ?? null) !== JSON.stringify(plainNew(key))) changes.push({ field: key, from: current[key] ?? null, to: plainNew(key) })
			}
			for (const key of clean.unset) if (current[key] !== undefined) changes.push({ field: key, from: current[key], to: '(removed)' })
			if (clean.coverAlt !== undefined && clean.coverAlt !== cover?.alt) changes.push({ field: 'coverImage.alt', from: cover?.alt ?? null, to: clean.coverAlt })
			if (changes.length === 0) return ok({ id, changed: false, note: 'Nothing to change: the artwork already has these values.' })

			const update: Record<string, unknown> = {}
			for (const change of changes) {
				// A dotted path: update() writes that nested field only, the rest of coverImage stays as it is.
				if (change.field === 'coverImage.alt') update[change.field] = clean.coverAlt
				else if (clean.unset.includes(change.field)) update[change.field] = FieldValue.delete()
				else if (change.field === 'techniqueId') update.techniqueId = refFor(db, 'techniques', String(clean.set.techniqueId))
				else if (change.field === 'seriesId') update.seriesId = refFor(db, 'series', String(clean.set.seriesId))
				else update[change.field] = clean.set[change.field]
			}
			Object.assign(update, stampUpdate(config))

			let seriesUpdate: { ref: DocumentReference; data: Record<string, unknown> } | undefined
			if (leavingSeriesId) {
				const leaving = await db.collection('series').doc(leavingSeriesId).get()
				if (leaving.exists && idOf(leaving.get('featuredArtworkId')) === id) {
					seriesUpdate = { ref: leaving.ref, data: { featuredArtworkId: FieldValue.delete(), ...stampUpdate(config) } }
					warnings.push(warn('FEATURED_REMOVED', { reason: `This artwork was the featured artwork of the series "${leaving.get('name')}"; that setting is cleared (the site falls back to the first artwork in chronological order).` }))
				}
			}

			if (dry) {
				appendAudit(config, { tool: 'update_artwork', input: args, dryRun: true, documentIds: [id], result: 'ok' })
				const confirmation = issueConfirmation('update_artwork', payload, {}, config.confirmationTtlSeconds)
				const sideEffects = [`Updates ${changes.length} field(s) of artwork ${id}.`, ...(seriesUpdate ? [`Also clears featuredArtworkId of series ${leavingSeriesId}.`] : [])]
				return ok({ dryRun: true, dryRunBecause: dryRunReason(config, args.dryRun), id, wouldChange: changes, sideEffects, ...(seriesUpdate ? { alsoUpdatesSeries: leavingSeriesId } : {}), ...confirmation }, warnings)
			}

			if (gate) spendConfirmation(gate.token)
			const batch = db.batch()
			batch.update(snap.ref, update as UpdateData<DocumentData>)
			if (seriesUpdate) batch.update(seriesUpdate.ref, seriesUpdate.data as UpdateData<DocumentData>)
			await batch.commit()
			appendAudit(config, { tool: 'update_artwork', input: args, dryRun: false, documentIds: [id, ...(seriesUpdate ? [seriesUpdate.ref.id] : [])], result: 'ok' })
			return ok({ id, changed: true, changes, backofficeUrl: backofficeUrl(config, 'artworks', id) }, warnings)
		}),
	)

	registerImageAttachTool(server, config)
}
