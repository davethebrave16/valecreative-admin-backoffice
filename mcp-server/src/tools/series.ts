import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import type { Config } from '../config.js'
import { RefusalError, ok, refuse, runTool } from '../errors.js'
import { getDb } from '../firebase.js'
import { backofficeUrl } from '../links.js'
import { idOf, serializeDoc } from '../serialize.js'

const READ_ONLY = { readOnlyHint: true, idempotentHint: true, openWorldHint: false } as const

// English twin required whenever the Italian field is filled (valecreative-site fetchContent.ts):
// otherwise the /en page is noindex and loses its hreflang pair.
const EN_PAIRS = [
	['name', 'nameEn'],
	['description', 'descriptionEn'],
	['intro', 'introEn'],
] as const

export const registerSeriesReadTools = (server: McpServer, config: Config): void => {
	server.registerTool(
		'get_series',
		{
			title: 'Get one series',
			description:
				'Series document with its linked artworks in the order the site uses (year ascending, no year last, then title, then slug), the featured artwork the site will actually show, and `listable` (published AND at least one artwork: the only series that appear in lists, the sitemap and links). Give exactly one of `id` or `slug`.',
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
				? await db.collection('series').doc(args.id).get()
				: (await db.collection('series').where('slug', '==', args.slug).limit(1).get()).docs[0]
			if (!snap?.exists) throw new RefusalError(refuse('NOT_FOUND', { reason: `No series found for ${args.id ? `id "${args.id}"` : `slug "${args.slug}"`}.` }))

			// seriesId is a DocumentReference on current data but may be a plain string on older documents.
			const ref = db.collection('series').doc(snap.id)
			const [asRef, asString] = await Promise.all([
				db.collection('artworks').where('seriesId', '==', ref).get(),
				db.collection('artworks').where('seriesId', '==', snap.id).get(),
			])
			const linked = new Map([...asRef.docs, ...asString.docs].map((d) => [d.id, d]))

			const artworks = [...linked.values()]
				.map((d) => ({
					id: d.id,
					slug: String(d.get('slug') ?? ''),
					title: String(d.get('title') ?? ''),
					titleEn: (d.get('titleEn') as string | undefined) ?? null,
					year: (d.get('year') as number | undefined) ?? null,
					hasCoverImage: Boolean(d.get('coverImage')?.original),
					backofficeUrl: backofficeUrl(config, 'artworks', d.id),
				}))
				.sort(
					(a, b) =>
						(a.year || Infinity) - (b.year || Infinity) ||
						a.title.localeCompare(b.title, 'it') ||
						a.slug.localeCompare(b.slug),
				)

			const series = serializeDoc(snap, config)
			const storedFeaturedId = idOf(snap.get('featuredArtworkId')) ?? null
			const storedIsLinked = storedFeaturedId !== null && artworks.some((a) => a.id === storedFeaturedId)
			const effectiveFeatured = artworks.find((a) => a.id === storedFeaturedId) ?? artworks[0] ?? null
			const published = snap.get('published') === true

			return ok({
				series,
				artworks,
				featured: {
					storedId: storedFeaturedId,
					storedIsInSeries: storedFeaturedId === null ? null : storedIsLinked,
					effective: effectiveFeatured && { id: effectiveFeatured.id, slug: effectiveFeatured.slug, title: effectiveFeatured.title },
					note:
						storedFeaturedId === null
							? 'No featured artwork set: the site uses the first artwork in chronological order.'
							: storedIsLinked
								? undefined
								: 'The stored featured artwork is no longer in this series: the site falls back to the first artwork in chronological order.',
				},
				published,
				listable: published && artworks.length > 0,
				missingEnglish: EN_PAIRS.filter(([it, en]) => snap.get(it) && !snap.get(en)).map(([, en]) => en),
				backofficeUrl: backofficeUrl(config, 'series', snap.id),
			})
		}),
	)
}
