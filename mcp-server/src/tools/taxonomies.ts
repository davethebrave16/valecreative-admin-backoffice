import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { Config } from '../config.js'
import { ok, runTool } from '../errors.js'
import { getDb } from '../firebase.js'

const READ_ONLY = { readOnlyHint: true, idempotentHint: true, openWorldHint: false } as const

export const registerTaxonomyTools = (server: McpServer, config: Config): void => {
	server.registerTool(
		'list_taxonomies',
		{
			title: 'List categories, techniques and series',
			description:
				'Returns every category, technique and series with id, slug and IT/EN names. Use it to offer only valid values (categoryIds, techniqueId, seriesId) when creating or editing artworks.',
			inputSchema: {},
			annotations: READ_ONLY,
		},
		runTool(async () => {
			const db = getDb(config)
			const [categories, techniques, series] = await Promise.all([
				db.collection('categories').get(),
				db.collection('techniques').get(),
				db.collection('series').get(),
			])
			const byName = <T extends { name: string }>(a: T, b: T) => a.name.localeCompare(b.name, 'it')

			return ok({
				categories: categories.docs
					.map((d) => ({ id: d.id, slug: d.get('slug'), name: d.get('name'), nameEn: d.get('nameEn') ?? null }))
					.sort(byName),
				techniques: techniques.docs
					.map((d) => ({
						id: d.id,
						slug: d.get('slug'),
						name: d.get('name'),
						nameEn: d.get('nameEn') ?? null,
						category: d.get('category'),
					}))
					.sort(byName),
				series: series.docs
					.map((d) => ({
						id: d.id,
						slug: d.get('slug'),
						name: d.get('name'),
						nameEn: d.get('nameEn') ?? null,
						published: d.get('published') === true,
					}))
					.sort(byName),
			})
		}),
	)
}
