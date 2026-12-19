// Structured refusals, confirmations and warnings (PLAN §4–§5, decision D9).
// `reason` and `howToProceed` are written for a human; the skill relays them in Italian.

export type RefusalCode =
	| 'SLUG_CHANGE_ON_PUBLISHED'
	| 'SLUG_STATUS_UNKNOWN'
	| 'SLUG_INVALID'
	| 'SLUG_TAKEN'
	| 'VALIDATION_FAILED'
	| 'NOT_FOUND'
	| 'NO_COVER_IMAGE'
	| 'FEATURED_NOT_IN_SERIES'
	| 'DRIVE_ACCESS_DENIED'
	| 'UNSUPPORTED_OPERATION'
	| 'CONFIRMATION_REQUIRED'
	| 'UPLOAD_VERIFICATION_FAILED'
	| 'VIDEO_HDR'
	| 'ALREADY_EXISTS'
	| 'UPLOAD_FAILED'

export type ConfirmationCode = 'NEEDS_CONFIRMATION'

export type WarningCode =
	| 'SERIES_EMPTY_ON_PUBLISH'
	| 'SERIES_MISSING_EN'
	| 'FEATURED_REMOVED'
	| 'POSSIBLE_DUPLICATE'
	| 'PUBLISH_INCLUDES_NEW_CONTENT'
	| 'VIDEO_COLOR_UNKNOWN'

export interface Explanation {
	reason: string
	howToProceed: string
}

export interface ToolWarning extends Explanation {
	code: WarningCode
}

export interface ToolSuccess<T> {
	ok: true
	data: T
	warnings: ToolWarning[]
}

export interface ToolRefusal extends Explanation {
	ok: false
	code: RefusalCode | ConfirmationCode
	/** Structured extra context (e.g. the artworks to move and their current series). */
	details?: unknown
}

export type ToolResult<T> = ToolSuccess<T> | ToolRefusal

// Default wording per code. Tools may override either field with a more specific sentence.
const DEFAULTS: Record<RefusalCode | ConfirmationCode | WarningCode, Explanation> = {
	SLUG_CHANGE_ON_PUBLISHED: {
		reason:
			'The slug is part of the public URL. Changing it breaks links already shared and indexed, and needs a 301 redirect in the site repo.',
		howToProceed:
			'Change it yourself in the backoffice and add a 301 rule in valecreative-site/firebase.json → hosting.redirects.',
	},
	SLUG_STATUS_UNKNOWN: {
		reason:
			'The assistant could not check whether this page is already live on the public site (the request failed), so it cannot tell if changing the slug is safe.',
		howToProceed: 'Retry in a moment. If the problem persists, change the slug manually in the backoffice.',
	},
	SLUG_INVALID: {
		reason: 'Slugs may only contain lowercase letters, digits and single hyphens (e.g. "luna-nel-bosco").',
		howToProceed: 'Use a slug in that form, or leave it empty to derive it from the title.',
	},
	SLUG_TAKEN: {
		reason: 'Another record in the same collection already uses this slug. Duplicate slugs make the site build fail.',
		howToProceed: 'Choose a different slug.',
	},
	VALIDATION_FAILED: {
		reason: 'Some fields are missing or have invalid values.',
		howToProceed: 'Fix the listed fields and try again.',
	},
	NOT_FOUND: {
		reason: 'No record matches the given id or slug.',
		howToProceed: 'Check the id/slug, or search with find_artwork / list_taxonomies.',
	},
	NO_COVER_IMAGE: {
		reason: 'This artwork has no cover image, so there is no cover alt text to change.',
		howToProceed: 'Add a cover first (import_image_from_drive, then attach_artwork_image, which takes the alt text).',
	},
	FEATURED_NOT_IN_SERIES: {
		reason: 'The featured artwork of a series must belong to that series.',
		howToProceed: 'Link the artwork to the series first (set_series_artworks), then set it as featured.',
	},
	DRIVE_ACCESS_DENIED: {
		reason: 'The Drive folder or file is not shared with the assistant’s service account.',
		howToProceed: 'Share the folder with the service account email as Viewer, then retry.',
	},
	UNSUPPORTED_OPERATION: {
		reason: 'This operation is outside what the assistant is allowed to do (no deleting, no publishing).',
		howToProceed: 'Do it yourself in the backoffice.',
	},
	CONFIRMATION_REQUIRED: {
		reason: 'Every write must first be approved by David as an exact recap.',
		howToProceed: 'Run the tool with dryRun: true, show the recap, and after his OK repeat the call with the confirmationToken.',
	},
	UPLOAD_VERIFICATION_FAILED: {
		reason: 'The image was uploaded but its public download URL does not serve it correctly, so it was not handed out.',
		howToProceed: 'Do not attach it. Run the import again (the failed upload stays in Storage as an orphan folder).',
	},
	VIDEO_HDR: {
		reason: 'The video is HDR (BT.2020 primaries and/or a PQ or HLG transfer): Meta rejects HDR video.',
		howToProceed: 'Fix the colour tag as described in references/social-assets.md of the valecreative-assistant skill (section "HDR videos", with the exact ffmpeg command: it re-tags the video as SDR BT.709, it does not convert the colours), then upload the new file.',
	},
	ALREADY_EXISTS: {
		reason: 'A file with this name already exists in Storage at that path. Uploads never overwrite.',
		howToProceed: 'Use the existing URL given in the details, or give the new file a different name.',
	},
	UPLOAD_FAILED: {
		reason: 'The upload of a file failed. The batch stopped there.',
		howToProceed: 'Nothing after the failed file was uploaded. Run a new dry run (files already uploaded will show as already existing) and retry the rest.',
	},
	NEEDS_CONFIRMATION: {
		reason: 'This change affects existing content and needs an explicit confirmation.',
		howToProceed: 'Ask David to confirm, then repeat the call with the confirmation flag set.',
	},
	SERIES_EMPTY_ON_PUBLISH: {
		reason: 'The series has no artworks: its page will be noindex and left out of the sitemap and lists.',
		howToProceed: 'Link artworks to the series before publishing, or publish anyway knowing the page stays hidden.',
	},
	SERIES_MISSING_EN: {
		reason: 'Some English fields are missing: the /en page becomes noindex and loses its hreflang pair.',
		howToProceed: 'Fill nameEn / descriptionEn / introEn, or accept the Italian-only page.',
	},
	FEATURED_REMOVED: {
		reason: 'The unlinked artwork was the series’ featured artwork: the site falls back to the first one in chronological order.',
		howToProceed: 'Pick a new featured artwork with set_featured_artwork if you want a specific cover.',
	},
	POSSIBLE_DUPLICATE: {
		reason: 'A record with a similar title/slug, or this Drive file, seems to be already imported.',
		howToProceed: 'Check the existing record before creating another one.',
	},
	VIDEO_COLOR_UNKNOWN: {
		reason: 'The video has no colour information (no colr atom), so it cannot be checked for HDR here.',
		howToProceed: 'If it comes from a phone or an HDR source, check it as described in references/social-assets.md of the valecreative-assistant skill (section "HDR videos") before posting.',
	},
	PUBLISH_INCLUDES_NEW_CONTENT: {
		reason:
			'Artworks have no draft state: anything created by the assistant goes live at the next Publish, even one done for an unrelated change.',
		howToProceed: 'Review the new records in the backoffice before pressing Publish.',
	},
}

export const ok = <T>(data: T, warnings: ToolWarning[] = []): ToolSuccess<T> => ({ ok: true, data, warnings })

export const refuse = (
	code: RefusalCode | ConfirmationCode,
	overrides: Partial<Explanation> & { details?: unknown } = {},
): ToolRefusal => {
	const { details, ...text } = overrides
	return {
		ok: false,
		code,
		...DEFAULTS[code],
		...text,
		...(details === undefined ? {} : { details }),
	}
}

export const warn = (code: WarningCode, overrides: Partial<Explanation> = {}): ToolWarning => ({
	code,
	...DEFAULTS[code],
	...overrides,
})

// Thrown by helpers deep in a tool so it can bail out with a structured refusal.
export class RefusalError extends Error {
	readonly refusal: ToolRefusal

	constructor(refusal: ToolRefusal) {
		super(`${refusal.code}: ${refusal.reason}`)
		this.refusal = refusal
		this.name = 'RefusalError'
	}
}

// MCP wire format. Refusals are expected outcomes, not failures: isError stays false so the model
// reads reason/howToProceed. Only unexpected exceptions become isError results.
export const toMcpResult = (result: ToolResult<unknown>) => ({
	content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }],
})

export const toMcpError = (error: unknown) => ({
	isError: true,
	content: [
		{
			type: 'text' as const,
			text: JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }),
		},
	],
})

// Wraps a tool handler: RefusalError → structured refusal, anything else → isError result.
export const runTool =
	<A>(handler: (args: A) => Promise<ToolResult<unknown>>) =>
	async (args: A) => {
		try {
			return toMcpResult(await handler(args))
		} catch (error) {
			if (error instanceof RefusalError) return toMcpResult(error.refusal)
			return toMcpError(error)
		}
	}
