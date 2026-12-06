import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { DocumentSnapshot, Firestore } from 'firebase-admin/firestore'
import { z } from 'zod'
import { toSlug } from '../backoffice.js'
import type { Config } from '../config.js'
import { RefusalError, ok, refuse, runTool, warn, type ToolWarning } from '../errors.js'
import { getDb } from '../firebase.js'
import { backofficeUrl } from '../links.js'
import { idOf, serializeDoc, serializeValue } from '../serialize.js'
import { checkPageStatus, mapLimit, type PageStatus } from '../site.js'

const READ_ONLY = { readOnlyHint: true, idempotentHint: true, openWorldHint: true } as const

// How many results get a live-page check by default, and the hard cap when the check is needed to filter.
const LIVE_CHECK_DEFAULT_MAX = 25
const LIVE_CHECK_FILTER_MAX = 60
const LIVE_CHECK_CONCURRENCY = 8

type Visibility = PageStatus | 'not_checked'

const nameMap = async (db: Firestore, collection: string): Promise<Map<string, { name: string; slug: string }>> => {
	const snap = await db.collection(collection).get()
	return new Map(snap.docs.map((d) => [d.id, { name: String(d.get('name') ?? ''), slug: String(d.get('slug') ?? '') }]))
}

const matchesQuery = (snap: DocumentSnapshot, needle: string): boolean =>
	[snap.get('slug'), snap.get('title'), snap.get('titleEn')].some(
		(value) => typeof value === 'string' && toSlug(value).includes(needle),
	)

// Gallery images of an artwork. NEVER orderBy('imagePosition') in the query: Firestore silently drops
// documents without that field (see CLAUDE.md "Gallery Image Ordering"). Query by uploadedAt, then
// re-sort client-side by imagePosition ?? Infinity (stable).
export const readGallery = async (config: Config, db: Firestore, artworkId: string) => {
	const snap = await db.collection('artworks').doc(artworkId).collection('gallery').orderBy('uploadedAt', 'asc').get()
	return snap.docs
		.map((d, index) => ({ index, doc: serializeDoc(d, config) }))
		.sort(
			(a, b) =>
				Number(a.doc.imagePosition ?? Infinity) - Number(b.doc.imagePosition ?? Infinity) || a.index - b.index,
		)
		.map(({ doc }) => doc)
}

export const registerArtworkReadTools = (server: McpServer, config: Config): void => {
	server.registerTool(
		'find_artwork',
		{
			title: 'Find artworks',
			description:
				'Searches artworks by title (IT/EN) or slug, accent-insensitive, with optional filters. Each result carries `visibility`: "live" (page exists on the public site), "not_live" (in Firestore but goes live at the next Publish) or "unknown". Artworks have no draft state, so use `createdByAssistant` + `onlyNotLive` to list what the assistant created that is still waiting for Publish. Also use it to check for duplicates before creating.',
			inputSchema: {
				query: z.string().optional().describe('Part of a title (IT or EN) or slug'),
				seriesId: z.string().optional(),
				origin: z.enum(['personal', 'commissioned']).optional(),
				createdByAssistant: z.boolean().optional().describe('Only records written by the assistant'),
				onlyNotLive: z.boolean().optional().describe('Only artworks whose page is not on the public site yet'),
				limit: z.number().int().min(1).max(50).default(20),
			},
			annotations: READ_ONLY,
		},
		runTool(async (args: { query?: string; seriesId?: string; origin?: 'personal' | 'commissioned'; createdByAssistant?: boolean; onlyNotLive?: boolean; limit: number }) => {
			const db = getDb(config)
			const needle = args.query ? toSlug(args.query) : ''

			const [artworks, series] = await Promise.all([db.collection('artworks').get(), nameMap(db, 'series')])

			let candidates = artworks.docs.filter((d) => {
				if (needle && !matchesQuery(d, needle)) return false
				if (args.seriesId && idOf(d.get('seriesId')) !== args.seriesId) return false
				if (args.origin && d.get('origin') !== args.origin) return false
				if (args.createdByAssistant && d.get('createdByAdmin') !== config.assistantAdminId) return false
				return true
			})

			// Exact slug matches first, then newest first.
			const createdMs = (d: DocumentSnapshot) => d.get('createdAt')?.toMillis?.() ?? 0
			candidates.sort(
				(a, b) =>
					Number(b.get('slug') === needle) - Number(a.get('slug') === needle) || createdMs(b) - createdMs(a),
			)

			let visibility = new Map<string, Visibility>()

			if (args.onlyNotLive) {
				if (candidates.length > LIVE_CHECK_FILTER_MAX) {
					throw new RefusalError(
						refuse('VALIDATION_FAILED', {
							reason: `onlyNotLive needs a live-page check for each candidate, and ${candidates.length} artworks match (maximum ${LIVE_CHECK_FILTER_MAX}).`,
							howToProceed: 'Narrow the search with query, seriesId, origin or createdByAssistant.',
						}),
					)
				}
				const statuses = await mapLimit(candidates, LIVE_CHECK_CONCURRENCY, (d) => checkPageStatus(config, 'works', d.get('slug')))
				visibility = new Map(candidates.map((d, i) => [d.id, statuses[i]]))
				// "unknown" is kept: hiding an artwork because the check failed would be a silent guess.
				candidates = candidates.filter((d) => visibility.get(d.id) !== 'live')
			}

			const total = candidates.length
			const page = candidates.slice(0, args.limit)

			const toCheck = page.filter((d) => !visibility.has(d.id)).slice(0, LIVE_CHECK_DEFAULT_MAX)
			const statuses = await mapLimit(toCheck, LIVE_CHECK_CONCURRENCY, (d) => checkPageStatus(config, 'works', d.get('slug')))
			toCheck.forEach((d, i) => visibility.set(d.id, statuses[i]))

			const notes: string[] = []
			if ([...visibility.values()].includes('unknown')) {
				notes.push('The public site could not be reached for some results, so their `visibility` is "unknown" (not guessed). Retry later if you need it.')
			}
			if (page.some((d) => !visibility.has(d.id))) {
				notes.push(`Only the first ${LIVE_CHECK_DEFAULT_MAX} results get a live check; the others show "not_checked". Narrow the search or use get_artwork.`)
			}

			// Q5 (a): artworks have no draft state, so surface what is waiting for the next Publish.
			const warnings: ToolWarning[] = []
			const pending = page.filter((d) => d.get('createdByAdmin') === config.assistantAdminId && visibility.get(d.id) === 'not_live')
			if (pending.length > 0) {
				warnings.push(
					warn('PUBLISH_INCLUDES_NEW_CONTENT', {
						reason: `${pending.length} artwork(s) created by the assistant are not on the public site yet and will go live at the next Publish, even one done for an unrelated change: ${pending.map((d) => d.get('slug')).join(', ')}.`,
					}),
				)
			}

			return ok(
				{
					total,
					returned: page.length,
					notes,
					artworks: page.map((d) => {
						const seriesId = idOf(d.get('seriesId'))
						return {
							id: d.id,
							slug: d.get('slug'),
							title: d.get('title'),
							titleEn: d.get('titleEn') ?? null,
							year: d.get('year'),
							origin: d.get('origin'),
							availability: d.get('availability'),
							series: seriesId ? { id: seriesId, name: series.get(seriesId)?.name ?? null } : null,
							hasCoverImage: Boolean(d.get('coverImage')?.original),
							createdByAssistant: d.get('createdByAdmin') === config.assistantAdminId,
							createdAt: serializeValue(d.get('createdAt')) ?? null,
							visibility: visibility.get(d.id) ?? 'not_checked',
							backofficeUrl: backofficeUrl(config, 'artworks', d.id),
						}
					}),
				},
				warnings,
			)
		}),
	)

	server.registerTool(
		'get_artwork',
		{
			title: 'Get one artwork',
			description:
				'Full artwork document (references flattened to ids) with resolved technique, categories and series names, gallery images in site order, live/not-live status and backoffice link. Give exactly one of `id` or `slug`.',
			inputSchema: {
				id: z.string().optional(),
				slug: z.string().optional(),
			},
			annotations: READ_ONLY,
		},
		runTool(async (args: { id?: string; slug?: string }) => {
			if (Boolean(args.id) === Boolean(args.slug)) {
				throw new RefusalError(
					refuse('VALIDATION_FAILED', {
						reason: 'Exactly one of `id` or `slug` is required.',
						howToProceed: 'Pass either the document id or the slug.',
					}),
				)
			}
			const db = getDb(config)
			const snap = args.id
				? await db.collection('artworks').doc(args.id).get()
				: (await db.collection('artworks').where('slug', '==', args.slug).limit(1).get()).docs[0]
			if (!snap?.exists) throw new RefusalError(refuse('NOT_FOUND', { reason: `No artwork found for ${args.id ? `id "${args.id}"` : `slug "${args.slug}"`}.` }))

			const artwork = serializeDoc(snap, config)
			const seriesId = idOf(snap.get('seriesId'))
			const techniqueId = idOf(snap.get('techniqueId'))
			const categoryIds = (snap.get('categoryIds') as string[] | undefined) ?? []

			const [gallery, series, technique, categories, visibility] = await Promise.all([
				readGallery(config, db, snap.id),
				seriesId ? db.collection('series').doc(seriesId).get() : undefined,
				techniqueId ? db.collection('techniques').doc(techniqueId).get() : undefined,
				Promise.all(categoryIds.map((id) => db.collection('categories').doc(id).get())),
				checkPageStatus(config, 'works', String(snap.get('slug'))),
			])

			return ok({
				artwork,
				series: series?.exists ? { id: series.id, slug: series.get('slug'), name: series.get('name'), published: series.get('published') === true } : null,
				technique: technique?.exists ? { id: technique.id, slug: technique.get('slug'), name: technique.get('name') } : null,
				categories: categories.filter((c) => c.exists).map((c) => ({ id: c.id, slug: c.get('slug'), name: c.get('name') })),
				gallery,
				visibility,
				backofficeUrl: backofficeUrl(config, 'artworks', snap.id),
			})
		}),
	)
}
