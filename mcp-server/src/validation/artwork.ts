import { ARTWORK_AVAILABILITY_LABELS, ARTWORK_ORIGIN_LABELS, type ArtworkAvailability, type ArtworkOrigin } from '../backoffice.js'

// Enum values come from the backoffice's own label maps (decision D3: no copies).
export const ORIGINS = Object.keys(ARTWORK_ORIGIN_LABELS) as [ArtworkOrigin, ...ArtworkOrigin[]]
export const AVAILABILITIES = Object.keys(ARTWORK_AVAILABILITY_LABELS) as [ArtworkAvailability, ...ArtworkAvailability[]]

export interface FieldError {
	field: string
	problem: string
}

export interface ArtworkInput {
	title?: string
	titleEn?: string | null
	slug?: string
	year?: number
	techniqueId?: string
	categoryIds?: string[]
	seriesId?: string | null
	origin?: ArtworkOrigin
	availability?: ArtworkAvailability
	price?: number | null
	featured?: boolean
	dimensions?: { height: number; width: number; unit?: string } | null
	support?: string | null
	description?: string | null
	descriptionEn?: string | null
	/** Update only: the alt text of the existing cover (`coverImage.alt`). */
	coverAlt?: string
	/** Never accepted: listed so that passing them is refused explicitly instead of silently ignored. */
	isHero?: boolean
	isIntro?: boolean
	showOnAboutPage?: boolean
}

export interface Adjustment {
	field: string
	value: unknown
	reason: string
}

export interface CleanArtwork {
	/** Plain values to write (references are resolved by the caller from techniqueId / seriesId). */
	set: Record<string, unknown>
	/** Optional fields to remove (update only). */
	unset: string[]
	/** New `coverImage.alt`: kept apart from `set` because it is nested; the caller checks there is a cover. */
	coverAlt?: string
	adjustments: Adjustment[]
}

export const COVER_ALT_MAX_LENGTH = 250

const OPTIONAL_TEXT = ['titleEn', 'support', 'description', 'descriptionEn'] as const
const isBlank = (value: unknown): boolean => value === null || (typeof value === 'string' && value.trim() === '')

// Pure validation + normalization shared by create_artwork and update_artwork.
//  - Strings are trimmed; blank optional fields are OMITTED on create and REMOVED on update (never saved as "").
//  - `isHero` / `isIntro` / `showOnAboutPage` are not accepted at all (single-artwork flags, out of scope).
//  - price is only meaningful for `for_sale` (the backoffice hides the field otherwise).
export const validateArtwork = (
	input: ArtworkInput,
	mode: 'create' | 'update',
	context: { currentYear: number; currentAvailability?: ArtworkAvailability },
): { errors: FieldError[]; clean: CleanArtwork } => {
	const errors: FieldError[] = []
	const clean: CleanArtwork = { set: {}, unset: [], adjustments: [] }
	const fail = (field: string, problem: string) => errors.push({ field, problem })

	// title
	if (input.title !== undefined) {
		const title = input.title.trim()
		if (title === '') fail('title', 'cannot be empty')
		else clean.set.title = title
	} else if (mode === 'create') fail('title', 'is required')

	// optional texts
	for (const field of OPTIONAL_TEXT) {
		const value = input[field]
		if (value === undefined) continue
		if (isBlank(value)) {
			if (mode === 'update') clean.unset.push(field)
		} else clean.set[field] = String(value).trim()
	}

	// cover alt text: never removed, only replaced
	if (input.coverAlt !== undefined) {
		const alt = input.coverAlt.trim()
		if (alt === '') fail('coverAlt', 'cannot be empty')
		else if (alt.length > COVER_ALT_MAX_LENGTH) fail('coverAlt', `must be at most ${COVER_ALT_MAX_LENGTH} characters (it is ${alt.length})`)
		else clean.coverAlt = alt
	}

	// year
	if (input.year !== undefined) {
		if (!Number.isInteger(input.year) || input.year < 1000 || input.year > context.currentYear + 1) {
			fail('year', `must be a whole year between 1000 and ${context.currentYear + 1}`)
		} else clean.set.year = input.year
	} else if (mode === 'create') {
		clean.set.year = context.currentYear
		clean.adjustments.push({ field: 'year', value: context.currentYear, reason: 'No year given: used the current year, like the backoffice form does.' })
	}

	// classification (existence of the referenced documents is checked by the caller)
	if (input.techniqueId !== undefined) {
		if (input.techniqueId.trim() === '') fail('techniqueId', 'cannot be empty')
		else clean.set.techniqueId = input.techniqueId.trim()
	} else if (mode === 'create') fail('techniqueId', 'is required')

	if (input.categoryIds !== undefined) {
		const ids = input.categoryIds.map((id) => id.trim())
		if (ids.length === 0 || ids.some((id) => id === '')) fail('categoryIds', 'needs at least one category id (no empty values)')
		else clean.set.categoryIds = [...new Set(ids)]
	} else if (mode === 'create') fail('categoryIds', 'is required (at least one category)')

	if (input.seriesId !== undefined) {
		if (isBlank(input.seriesId)) clean.unset.push('seriesId')
		else clean.set.seriesId = String(input.seriesId).trim()
	}

	// origin / availability
	if (input.origin !== undefined) {
		if (!ORIGINS.includes(input.origin)) fail('origin', `must be one of: ${ORIGINS.join(', ')}`)
		else clean.set.origin = input.origin
	} else if (mode === 'create') fail('origin', `is required (${ORIGINS.join(' | ')})`)

	if (input.availability !== undefined) {
		if (!AVAILABILITIES.includes(input.availability)) fail('availability', `must be one of: ${AVAILABILITIES.join(', ')}`)
		else clean.set.availability = input.availability
	} else if (mode === 'create') fail('availability', `is required (${AVAILABILITIES.join(' | ')})`)

	// price
	const effectiveAvailability = input.availability ?? context.currentAvailability
	if (input.price !== undefined) {
		if (input.price === null) clean.unset.push('price')
		else if (typeof input.price !== 'number' || !Number.isFinite(input.price) || input.price < 0) fail('price', 'must be a number ≥ 0')
		else if (effectiveAvailability !== 'for_sale') fail('price', 'is only used when availability is "for_sale"')
		else clean.set.price = input.price
	}

	// flags: only `featured` is accepted; the single-artwork flags are out of scope and refused explicitly.
	for (const flag of ['isHero', 'isIntro', 'showOnAboutPage'] as const) {
		if (input[flag] !== undefined) fail(flag, 'cannot be set by the assistant (single-artwork homepage/about flags): set it in the backoffice')
	}
	if (input.featured !== undefined) clean.set.featured = input.featured

	// dimensions
	if (input.dimensions !== undefined) {
		if (input.dimensions === null) clean.unset.push('dimensions')
		else {
			const { height, width } = input.dimensions
			const unit = (input.dimensions.unit ?? '').trim()
			if (!(height > 0) || !(width > 0)) fail('dimensions', 'height and width must be numbers > 0')
			else {
				clean.set.dimensions = { height, width, unit: unit || 'cm' }
				if (!unit) clean.adjustments.push({ field: 'dimensions.unit', value: 'cm', reason: 'No unit given: used "cm", the backoffice default.' })
			}
		}
	}

	return { errors, clean }
}
