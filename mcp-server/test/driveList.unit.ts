import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'

// Static guard: the paging contract of list_drive_images must stay declared (the tool itself needs Drive + Firestore).
const source = readFileSync(new URL('../src/tools/drive.ts', import.meta.url), 'utf8')
for (const needle of ["show: z.enum(['new', 'imported', 'all']).default('new')", 'DEFAULT_PAGE_SIZE = 30', 'pageToken: z.string().optional()', 'truncated,', 'truncatedNote']) {
	assert.ok(source.includes(needle), `missing: ${needle}`)
}
assert.ok(!source.includes('thumbnailLink: image'), 'rows must stay compact')
console.log('driveList unit: OK')
