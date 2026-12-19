// Unit tests for the coverAlt rules of validateArtwork.
import assert from 'node:assert/strict'
import { COVER_ALT_MAX_LENGTH, validateArtwork } from '../src/validation/artwork.js'

const run = (coverAlt?: string) => validateArtwork(coverAlt === undefined ? {} : { coverAlt }, 'update', { currentYear: 2026 })

assert.deepEqual(run(), { errors: [], clean: { set: {}, unset: [], adjustments: [] } })
assert.equal(run('  Un gatto nero sul davanzale.  ').clean.coverAlt, 'Un gatto nero sul davanzale.')
assert.deepEqual(run('x').clean.set, {}, 'the nested field never goes into the flat set')
for (const bad of ['', '   ', 'a'.repeat(COVER_ALT_MAX_LENGTH + 1)]) {
	const { errors, clean } = run(bad)
	assert.equal(errors[0]?.field, 'coverAlt')
	assert.equal(clean.coverAlt, undefined)
}
assert.equal(run('a'.repeat(COVER_ALT_MAX_LENGTH)).errors.length, 0)
console.log('artwork validation: ok')
