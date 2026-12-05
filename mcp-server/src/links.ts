import type { Config } from './config.js'

// react-admin uses hash routing: https://<backoffice>/#/artworks/<id>/show
export const backofficeUrl = (config: Config, resource: 'artworks' | 'series', id: string): string =>
	`${config.backofficeBaseUrl}/#/${resource}/${encodeURIComponent(id)}/show`
