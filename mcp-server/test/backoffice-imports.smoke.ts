// Phase 1 check: the backoffice's pure modules compile and run when imported from mcp-server/.
// Run with: npm run test:smoke
import assert from 'node:assert/strict'
import { SLUG_PATTERN, coverFileName, galleryFileName, toSlug } from '../src/backoffice.js'

assert.equal(toSlug("Luna dell'Anello è già qui"), 'luna-dellanello-e-gia-qui')
assert.ok(SLUG_PATTERN.test('luna-nel-bosco'))
assert.ok(!SLUG_PATTERN.test('Luna_nel_bosco'))
assert.equal(coverFileName('luna-nel-bosco', 'IMG 001.JPG'), 'luna-nel-bosco.jpg')
assert.equal(galleryFileName('luna-nel-bosco', 2, 'x.PNG', []), 'luna-nel-bosco-2.png')
assert.match(galleryFileName('luna-nel-bosco', 2, 'x.png', ['luna-nel-bosco-2.png']), /^luna-nel-bosco-2-[0-9a-f-]{4}\.png$/)
console.log('backoffice imports: OK')
