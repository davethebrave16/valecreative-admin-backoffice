// Unit tests for the pure rules of upload_social_assets (src/social.ts).
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { contentMatchesType, currentMonth, destinationPath, fileNameProblem, resolveSourceFile, runBatch, socialTypeOf } from '../src/social.js'
import { sdrMp4 } from './mp4Fixture.js'

let passed = 0
const check = async (label: string, fn: () => Promise<void> | void) => {
	await fn()
	passed++
	console.log(`  ok  ${label}`)
}

await check('file names: only lowercase letters, digits, - _ .', () => {
	for (const good of ['01-post.jpg', 'reel-hello_world.mp4', 'a.png', '2026-12.jpeg']) assert.equal(fileNameProblem(good), null, good)
	for (const bad of ['', '.', '..', '.hidden.jpg', '../x.jpg', 'a/b.jpg', '/etc/passwd', 'a\\b.jpg', 'A.jpg', 'a b.jpg', 'è.jpg', 'a..b/../c.jpg', '-x.jpg', `${'a'.repeat(100)}.jpg`]) assert.ok(fileNameProblem(bad), JSON.stringify(bad))
})
await check('types: jpg/jpeg/png/mp4 only, with their content type and limits', () => {
	assert.deepEqual([socialTypeOf('a.jpg')?.contentType, socialTypeOf('a.jpeg')?.contentType, socialTypeOf('a.png')?.contentType, socialTypeOf('a.mp4')?.contentType], ['image/jpeg', 'image/jpeg', 'image/png', 'video/mp4'])
	for (const bad of ['a.gif', 'a.webp', 'a.mov', 'a.txt', 'a', 'a.jpg.exe', 'a.JPG']) assert.equal(socialTypeOf(bad), undefined, bad)
	assert.equal(socialTypeOf('a.jpg')?.maxBytes, 20 * 1048576)
	assert.equal(socialTypeOf('a.mp4')?.maxBytes, 300 * 1048576)
})
await check('content must match the extension', () => {
	const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0])
	const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])
	const mp4 = sdrMp4().subarray(0, 16)
	const mov = Buffer.concat([Buffer.from([0, 0, 0, 20]), Buffer.from('ftypqt  ')])
	assert.ok(contentMatchesType(socialTypeOf('a.jpg')!, 'a.jpg', jpg))
	assert.ok(contentMatchesType(socialTypeOf('a.png')!, 'a.png', png))
	assert.ok(contentMatchesType(socialTypeOf('a.mp4')!, 'a.mp4', mp4))
	assert.ok(!contentMatchesType(socialTypeOf('a.jpg')!, 'a.jpg', png))
	assert.ok(!contentMatchesType(socialTypeOf('a.png')!, 'a.png', jpg))
	assert.ok(!contentMatchesType(socialTypeOf('a.mp4')!, 'a.mp4', jpg))
	assert.ok(!contentMatchesType(socialTypeOf('a.mp4')!, 'a.mp4', mov))
})
await check('destination is always social/<month>/<name>', () => assert.equal(destinationPath('2026-12', '01-a.jpg'), 'social/2026-12/01-a.jpg'))
await check('current month is YYYY-MM', () => {
	assert.equal(currentMonth(new Date(2026, 11, 6)), '2026-12')
	assert.equal(currentMonth(new Date(2027, 0, 1)), '2027-01')
})

const root = mkdtempSync(join(tmpdir(), 'vc-social-'))
const outside = mkdtempSync(join(tmpdir(), 'vc-outside-'))
mkdirSync(join(root, '2026-12'))
mkdirSync(join(root, '2026-12', 'sub'))
writeFileSync(join(root, '2026-12', 'a.jpg'), 'x')
writeFileSync(join(root, '2026-12', 'sub', 'deep.jpg'), 'x')
writeFileSync(join(outside, 'secret.jpg'), 'secret')
symlinkSync(join(outside, 'secret.jpg'), join(root, '2026-12', 'escape.jpg'))
symlinkSync(join(root, '2026-12', 'a.jpg'), join(root, '2026-12', 'inside-link.jpg'))
symlinkSync(outside, join(root, '2026-11'))
symlinkSync(outside, join(root, '2026-12', 'linkdir'))

await check('a regular file in the month folder resolves', async () => {
	const result = await resolveSourceFile(root, '2026-12', 'a.jpg')
	assert.equal(result.ok, true)
})
await check('a link that leaves the month folder is refused', async () => {
	const result = await resolveSourceFile(root, '2026-12', 'escape.jpg')
	assert.equal(result.ok, false)
	assert.match((result as { problem: string }).problem, /leaves/)
})
await check('a month folder that is a link out of the root is refused', async () => assert.equal((await resolveSourceFile(root, '2026-11', 'secret.jpg')).ok, false))
await check('a link to a folder outside is refused', async () => assert.equal((await resolveSourceFile(root, '2026-12', 'linkdir')).ok, false))
await check('a link staying inside the month folder is fine', async () => assert.equal((await resolveSourceFile(root, '2026-12', 'inside-link.jpg')).ok, true))
await check('missing file, missing month and missing root are refused with a reason', async () => {
	assert.match((await resolveSourceFile(root, '2026-12', 'nope.jpg') as { problem: string }).problem, /not found/)
	assert.match((await resolveSourceFile(root, '2025-01', 'a.jpg') as { problem: string }).problem, /no folder/)
	assert.match((await resolveSourceFile(join(root, 'missing'), '2026-12', 'a.jpg') as { problem: string }).problem, /does not exist/)
})
await check('a directory is not a file', async () => assert.equal((await resolveSourceFile(root, '2026-12', 'sub')).ok, false))

await check('runBatch uploads in order and stops at the first failure, reporting what was done', async () => {
	const attempted: string[] = []
	const outcome = await runBatch(['a', 'b', 'c', 'd'], async (item) => {
		attempted.push(item)
		if (item === 'c') throw new Error('boom')
		return item.toUpperCase()
	})
	assert.deepEqual(attempted, ['a', 'b', 'c'])
	assert.deepEqual(outcome.uploaded, ['A', 'B'])
	assert.equal(outcome.failed?.item, 'c')
	assert.deepEqual(outcome.notAttempted, ['d'])
	const clean = await runBatch(['a', 'b'], async (item) => item)
	assert.deepEqual([clean.uploaded, clean.failed, clean.notAttempted], [['a', 'b'], undefined, []])
})

console.log(`social unit tests: ${passed} passed`)
