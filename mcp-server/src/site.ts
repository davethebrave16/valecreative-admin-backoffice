import type { Config } from './config.js'

// 'live' = the public page exists (HTTP 2xx), 'not_live' = the site answered 404/410,
// 'unknown' = anything else (network error, timeout, 5xx…): never guessed (see SLUG_STATUS_UNKNOWN).
export type PageStatus = 'live' | 'not_live' | 'unknown'

const TIMEOUT_MS = 6000

// Artworks have no `published` flag (audit F1/F2): a page that exists on the public site is live.
// The site is rebuilt only at Publish, so this reflects what visitors can see right now.
export const checkPageStatus = async (config: Config, kind: 'works' | 'series', slug: string): Promise<PageStatus> => {
	try {
		const res = await fetch(`${config.siteBaseUrl}/it/${kind}/${encodeURIComponent(slug)}`, {
			method: 'HEAD',
			redirect: 'follow',
			signal: AbortSignal.timeout(TIMEOUT_MS),
		})
		if (res.ok) return 'live'
		if (res.status === 404 || res.status === 410) return 'not_live'
		return 'unknown'
	} catch {
		return 'unknown'
	}
}

// Runs `worker` over `items` with a bounded number in flight.
export const mapLimit = async <T, R>(items: T[], limit: number, worker: (item: T) => Promise<R>): Promise<R[]> => {
	const results = new Array<R>(items.length)
	let next = 0
	await Promise.all(
		Array.from({ length: Math.min(limit, items.length) }, async () => {
			while (next < items.length) {
				const index = next++
				results[index] = await worker(items[index])
			}
		}),
	)
	return results
}
