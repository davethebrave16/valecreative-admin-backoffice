import type { Adjustment, FieldError } from './artwork.js'

export interface SeriesInput {
	name?: string
	nameEn?: string | null
	slug?: string
	/** Short text: cards, hero, meta description. */
	description?: string | null
	descriptionEn?: string | null
	/** Long plain text for the detail page; paragraphs separated by a blank line. */
	intro?: string | null
	introEn?: string | null
	order?: number
	published?: boolean
}

export interface CleanSeries {
	set: Record<string, unknown>
	unset: string[]
	adjustments: Adjustment[]
	notes: string[]
}

const OPTIONAL_TEXT = ['nameEn', 'description', 'descriptionEn', 'intro', 'introEn'] as const
const SHORT_FIELDS = ['description', 'descriptionEn'] as const
const SHORT_DESCRIPTION_TARGET = 160
const isBlank = (value: unknown): boolean => value === null || (typeof value === 'string' && value.trim() === '')

// Pure validation + normalization shared by create_series and update_series (mirrors the backoffice forms).
//  - Blank optional fields are omitted on create and removed on update (never saved as "").
//  - `description` is SHORT text (cards, hero, meta): a blank line inside it means a long text went into the
//    wrong field and is refused; long copy belongs in `intro`.
//  - `published` is only accepted on update: a new series always starts unpublished.
export const validateSeries = (input: SeriesInput, mode: 'create' | 'update'): { errors: FieldError[]; clean: CleanSeries } => {
	const errors: FieldError[] = []
	const clean: CleanSeries = { set: {}, unset: [], adjustments: [], notes: [] }
	const fail = (field: string, problem: string) => errors.push({ field, problem })

	if (input.name !== undefined) {
		const name = input.name.trim()
		if (name === '') fail('name', 'cannot be empty')
		else clean.set.name = name
	} else if (mode === 'create') fail('name', 'is required')

	for (const field of OPTIONAL_TEXT) {
		const value = input[field]
		if (value === undefined) continue
		if (isBlank(value)) {
			if (mode === 'update') clean.unset.push(field)
			continue
		}
		const text = String(value).replace(/\r\n/g, '\n').trim()
		if ((SHORT_FIELDS as readonly string[]).includes(field) && /\n\s*\n/.test(text)) {
			fail(field, 'is the SHORT description (cards, hero, meta description) and must be a single paragraph: put long, multi-paragraph copy in `intro` / `introEn`')
			continue
		}
		clean.set[field] = text
		if ((SHORT_FIELDS as readonly string[]).includes(field) && text.length > SHORT_DESCRIPTION_TARGET) {
			clean.notes.push(`${field} is ${text.length} characters: it is used as meta description, so aim for under ${SHORT_DESCRIPTION_TARGET} (the site shortens it at a sentence boundary).`)
		}
	}

	if (input.order !== undefined) {
		if (typeof input.order !== 'number' || !Number.isFinite(input.order)) fail('order', 'must be a number (lower numbers appear first)')
		else clean.set.order = input.order
	} else if (mode === 'create') {
		clean.set.order = 0
		clean.adjustments.push({ field: 'order', value: 0, reason: 'No order given: used 0, the backoffice default (lower numbers appear first).' })
	}

	if (input.published !== undefined) {
		if (mode === 'create') fail('published', 'cannot be set when creating: a new series always starts unpublished (publish it later with update_series, only if David asks)')
		else clean.set.published = input.published
	}

	return { errors, clean }
}
