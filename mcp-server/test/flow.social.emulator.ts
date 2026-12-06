// upload_social_assets against the Firebase EMULATORS (Storage). Nothing touches production; no Drive access.
// Run with: npm run test:emulator
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { initializeApp } from 'firebase-admin/app'
import { getStorage } from 'firebase-admin/storage'
import sharp from 'sharp'
import { hlgMp4, makeMp4, pqMp4, sdrMp4 } from './mp4Fixture.js'

const PROJECT = 'demo-valecreative'
const BUCKET = 'demo-valecreative.appspot.com'
const MONTH = '2026-12'

assert.ok(process.env.FIRESTORE_EMULATOR_HOST && process.env.FIREBASE_STORAGE_EMULATOR_HOST, 'run through `firebase emulators:exec`')
const tmp = mkdtempSync(join(tmpdir(), 'vc-social-test-'))
const sourceRoot = join(tmp, 'social')
const monthDir = join(sourceRoot, MONTH)
mkdirSync(monthDir, { recursive: true })
const outside = join(tmp, 'outside')
mkdirSync(outside)

const jpeg = await sharp({ create: { width: 64, height: 48, channels: 3, background: '#2e6b55' } }).jpeg().toBuffer()
const png = await sharp({ create: { width: 32, height: 32, channels: 3, background: '#ffffff' } }).png().toBuffer()
const put = (name: string, bytes: Buffer | string) => writeFileSync(join(monthDir, name), bytes)
put('01-post.jpg', jpeg)
put('02-story.png', png)
put('reel-sdr.mp4', sdrMp4({ moovAtEnd: true, mediaBytes: 300_000 }))
put('reel-pq.mp4', pqMp4())
put('reel-hlg.mp4', hlgMp4({ moovAtEnd: true }))
put('reel-nocolr.mp4', makeMp4())
put('clip.mov', sdrMp4())
put('notes.txt', 'hello')
put('animated.gif', Buffer.from('GIF89a'))
put('fake.jpg', png) // a PNG named .jpg
put('fake.mp4', jpeg) // a JPEG named .mp4
put('empty.jpg', Buffer.alloc(0))
put('huge.jpg', Buffer.concat([jpeg.subarray(0, 3), Buffer.alloc(20 * 1048576)])) // 20 MB + 3 bytes
put('Upper.jpg', jpeg)
put('with space.jpg', jpeg)
writeFileSync(join(outside, 'secret.jpg'), jpeg)
symlinkSync(join(outside, 'secret.jpg'), join(monthDir, 'escape.jpg'))
writeFileSync(join(tmp, 'top-secret.jpg'), jpeg)

const env: Record<string, string> = {
	...(Object.fromEntries(Object.entries(process.env).filter(([, v]) => v !== undefined)) as Record<string, string>),
	FIREBASE_PROJECT_ID: PROJECT,
	FIREBASE_STORAGE_BUCKET: BUCKET,
	STORAGE_EMULATOR_HOST: `http://${process.env.FIREBASE_STORAGE_EMULATOR_HOST}`,
	DRY_RUN: 'false',
	SOCIAL_SOURCE_DIR: sourceRoot,
	DRIVE_IMPORTS_PATH: join(tmp, 'drive-imports.jsonl'),
	AUDIT_LOG_PATH: join(tmp, 'audit.jsonl'),
}
initializeApp({ projectId: PROJECT, storageBucket: BUCKET })
const bucket = getStorage().bucket(BUCKET)
const allObjects = async (): Promise<string[]> => (await bucket.getFiles())[0].map((f) => f.name).sort()
const objects = async (): Promise<string[]> => (await allObjects()).filter((n) => n.startsWith('social/'))
// Earlier flows leave artwork files in the shared emulator: they must stay exactly as they are.
const outsideSocialBefore = (await allObjects()).filter((n) => !n.startsWith('social/'))

const client = new Client({ name: 'social-flow-test', version: '0' })
await client.connect(new StdioClientTransport({ command: 'node', args: ['dist/index.js'], env, stderr: 'ignore' }))
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const call = async (args: Record<string, unknown>): Promise<any> => JSON.parse(((await client.callTool({ name: 'upload_social_assets', arguments: args })).content as { text: string }[])[0].text)
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const dryRun = (files: string[], extra: Record<string, unknown> = {}): Promise<any> => call({ files, month: MONTH, dryRun: true, ...extra })
let passed = 0
const check = (label: string, fn: () => void) => {
	fn()
	passed++
	console.log(`  ok  ${label}`)
}
const md5 = (bytes: Buffer) => createHash('md5').update(bytes).digest('hex')

console.log('upload_social_assets')
const tools = (await client.listTools()).tools.map((t) => t.name)
check('registered, and no delete tool exists', () => {
	assert.ok(tools.includes('upload_social_assets'))
	assert.ok(!tools.some((t) => /delete|remove/.test(t)))
})

// ── refusals: nothing may be written ─────────────────────────────────────────
const refused = async (files: string[], code: string, extra: Record<string, unknown> = {}) => {
	const result = await dryRun(files, extra)
	assert.equal(result.ok, false, JSON.stringify(result))
	assert.equal(result.code, code, JSON.stringify(result))
	assert.equal(result.confirmationToken, undefined)
	return result
}

const traversal = ['../top-secret.jpg', '/etc/hosts', `${tmp}/top-secret.jpg`, 'sub/a.jpg', '..', '.', 'a\\b.jpg', '....//x.jpg', 'escape.jpg']
for (const name of traversal) await refused([name], 'VALIDATION_FAILED')
const escaped = await dryRun(['escape.jpg'])
check('the symlink is refused because it leaves the folder', () => assert.match(escaped.details.files[0].reason, /leaves/))
await refused(['01-post.jpg'], 'VALIDATION_FAILED', { month: '../2026-12' })
await refused(['01-post.jpg'], 'VALIDATION_FAILED', { month: '2026-13' })
await refused(['01-post.jpg'], 'VALIDATION_FAILED', { month: '2025-01' }) // no such folder
await refused(['01-post.jpg', '01-post.jpg'], 'VALIDATION_FAILED')

for (const name of ['Upper.jpg', 'with space.jpg']) await refused([name], 'VALIDATION_FAILED')
const wrongTypes = ['clip.mov', 'notes.txt', 'animated.gif', 'fake.jpg', 'fake.mp4', 'empty.jpg', 'huge.jpg']
const reasons: string[] = []
for (const name of wrongTypes) reasons.push((await refused([name], 'VALIDATION_FAILED')).details.files[0].reason)
check('wrong extension, content that does not match it, empty and oversize files are refused', () => {
	assert.match(reasons[0], /unsupported type/)
	assert.match(reasons[3], /not what its extension says/)
	assert.match(reasons[5], /empty/)
	assert.match(reasons[6], /limit/)
})
assert.deepEqual(await objects(), [], 'nothing reached Storage after all the refusals')

// ── HDR ──────────────────────────────────────────────────────────────────────
const pq = await refused(['reel-pq.mp4'], 'VIDEO_HDR')
const hlg = await refused(['reel-hlg.mp4'], 'VIDEO_HDR')
check('HDR fixtures (PQ and HLG) are refused with VIDEO_HDR and a reason that points to the playbook', () => {
	assert.match(pq.details.files[0].hdr.summary, /PQ/)
	assert.match(hlg.details.files[0].hdr.summary, /HLG/)
	assert.match(pq.details.files[0].howToProceed, /references\/social-assets\.md/)
	assert.match(pq.howToProceed, /references\/social-assets\.md/)
})
const mixed = await dryRun(['01-post.jpg', 'reel-sdr.mp4', 'reel-pq.mp4'])
check('one HDR video refuses the whole batch, and every file still gets its verdict', () => {
	assert.equal(mixed.ok, false)
	assert.equal(mixed.code, 'VIDEO_HDR')
	assert.equal(mixed.confirmationToken, undefined)
	assert.deepEqual(mixed.details.files.map((f: { status: string }) => f.status), ['ok', 'ok', 'refused'])
	assert.equal(mixed.details.files[1].hdr.verdict, 'sdr')
})
const mixedCodes = await dryRun(['reel-pq.mp4', 'notes.txt'])
check('different problems in one batch give VALIDATION_FAILED at the top, each code in the files', () => {
	assert.equal(mixedCodes.code, 'VALIDATION_FAILED')
	assert.deepEqual(mixedCodes.details.files.map((f: { code: string }) => f.code), ['VIDEO_HDR', 'VALIDATION_FAILED'])
})
assert.deepEqual(await objects(), [])

// ── dry run of a good batch (SDR fixture accepted; a missing colr is a warning) ──
const batch = ['01-post.jpg', '02-story.png', 'reel-sdr.mp4', 'reel-nocolr.mp4']
const plan = await dryRun(batch)
check('dry run: every file with name, size, type, destination and HDR verdict; one token; nothing uploaded', () => {
	assert.equal(plan.ok, true, JSON.stringify(plan))
	assert.equal(plan.data.dryRun, true)
	assert.deepEqual(plan.data.files.map((f: { name: string }) => f.name), batch)
	assert.deepEqual(plan.data.files.map((f: { destination: string }) => f.destination), batch.map((n) => `social/${MONTH}/${n}`))
	assert.deepEqual(plan.data.files.map((f: { contentType: string }) => f.contentType), ['image/jpeg', 'image/png', 'video/mp4', 'video/mp4'])
	assert.equal(plan.data.files[0].sizeBytes, jpeg.length)
	assert.match(plan.data.files[0].hdr, /not applicable/)
	assert.equal(plan.data.files[2].hdr.verdict, 'sdr')
	assert.equal(plan.data.files[3].hdr.verdict, 'unknown')
	assert.ok(plan.data.confirmationToken && plan.data.sideEffects.length > 0)
	assert.ok(plan.warnings.some((w: { code: string; reason: string }) => w.code === 'VIDEO_COLOR_UNKNOWN' && w.reason.includes('reel-nocolr.mp4')))
	assert.equal(plan.warnings.length, 1)
})
const bare = await call({ files: batch, month: MONTH })
check('a real call without a token is refused', () => assert.equal(bare.code, 'CONFIRMATION_REQUIRED'))
const other = await call({ files: batch.slice(0, 3), month: MONTH, confirmationToken: plan.data.confirmationToken })
check('the token covers exactly this batch: a different list is refused', () => assert.equal(other.code, 'CONFIRMATION_REQUIRED'))
assert.deepEqual(await objects(), [])

// ── file changed after the recap ─────────────────────────────────────────────
put('02-story.png', await sharp({ create: { width: 33, height: 33, channels: 3, background: '#000000' } }).png().toBuffer())
const stale = await call({ files: batch, month: MONTH, confirmationToken: plan.data.confirmationToken })
check('a file that changed after the recap is refused and nothing is uploaded', () => {
	assert.equal(stale.code, 'VALIDATION_FAILED')
	assert.match(stale.reason, /02-story\.png/)
})
assert.deepEqual(await objects(), [])
put('02-story.png', png)

// ── the real upload ──────────────────────────────────────────────────────────
const plan2 = await dryRun(batch)
const done = await call({ files: batch, month: MONTH, confirmationToken: plan2.data.confirmationToken })
check('real call uploads the whole batch and returns the URLs', () => {
	assert.equal(done.ok, true, JSON.stringify(done))
	assert.deepEqual(done.data.uploaded.map((u: { name: string }) => u.name), batch)
	assert.equal(done.data.urls.length, 4)
	assert.equal(done.warnings.length, 1)
})
const reuse = await call({ files: batch, month: MONTH, confirmationToken: plan2.data.confirmationToken })
assert.equal(reuse.ok, false)
assert.ok(['CONFIRMATION_REQUIRED', 'ALREADY_EXISTS'].includes(reuse.code), 'the token is single use')
assert.deepEqual(await objects(), batch.map((n) => `social/${MONTH}/${n}`).sort())
for (const item of done.data.uploaded as { name: string; destination: string; url: string; contentType: string }[]) {
	const [meta] = await bucket.file(item.destination).getMetadata()
	const res = await fetch(item.url)
	const body = Buffer.from(await res.arrayBuffer())
	const local = readFileSync(join(monthDir, item.name))
	check(`${item.name}: metadata, anonymous GET and bytes`, () => {
		assert.equal(meta.cacheControl, 'public, max-age=31536000, immutable')
		assert.equal(meta.contentType, item.contentType)
		assert.ok(String(meta.metadata?.firebaseStorageDownloadTokens ?? '').length > 10)
		assert.ok(item.url.includes(`token=${meta.metadata?.firebaseStorageDownloadTokens}`))
		assert.equal(res.status, 200)
		assert.equal(res.headers.get('content-type')?.split(';')[0], item.contentType)
		assert.equal(md5(body), md5(local))
	})
}

// ── no overwrite ─────────────────────────────────────────────────────────────
const again = await dryRun(['01-post.jpg', 'reel-sdr.mp4'])
const firstUrl = (done.data.uploaded as { name: string; url: string }[]).find((u) => u.name === '01-post.jpg')!.url
check('an existing object is refused with ALREADY_EXISTS and its existing URL', () => {
	assert.equal(again.ok, false)
	assert.equal(again.code, 'ALREADY_EXISTS')
	assert.equal(again.confirmationToken, undefined)
	assert.equal(again.details.files[0].existingUrl, firstUrl)
	assert.equal(again.details.files[0].status, 'refused')
})
put('01-post.jpg', await sharp({ create: { width: 10, height: 10, channels: 3, background: '#ff0000' } }).jpeg().toBuffer())
const beforeBytes = Buffer.from(await (await fetch(firstUrl)).arrayBuffer())
await refused(['01-post.jpg'], 'ALREADY_EXISTS')
assert.equal(md5(Buffer.from(await (await fetch(firstUrl)).arrayBuffer())), md5(beforeBytes))

// ── a file that appears between the recap and the upload is never overwritten ──
put('03-later.jpg', jpeg)
const planLater = await dryRun(['03-later.jpg'])
await bucket.file(`social/${MONTH}/03-later.jpg`).save(Buffer.from([0xff, 0xd8, 0xff, 1, 2, 3]), { resumable: false, contentType: 'image/jpeg' })
const raced = await call({ files: ['03-later.jpg'], month: MONTH, confirmationToken: planLater.data.confirmationToken })
check('created by someone else after the dry run: refused, not overwritten', () => assert.equal(raced.code, 'ALREADY_EXISTS'))
assert.equal((await bucket.file(`social/${MONTH}/03-later.jpg`).download())[0].length, 6, 'the other upload is intact')

// ── default month ────────────────────────────────────────────────────────────
const now = new Date()
const thisMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`
mkdirSync(join(sourceRoot, thisMonth), { recursive: true })
writeFileSync(join(sourceRoot, thisMonth, 'default.jpg'), jpeg)
const dflt = await call({ files: ['default.jpg'], dryRun: true })
check('month defaults to the current month', () => assert.equal(dflt.data.files[0].destination, `social/${thisMonth}/default.jpg`))

// ── audit log: one line per file ─────────────────────────────────────────────
const audit = readFileSync(env.AUDIT_LOG_PATH, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((e) => e.tool === 'upload_social_assets')
check('audit log has one real entry per uploaded file, with the Storage path', () => {
	const real = audit.filter((e) => e.dryRun === false && e.result === 'ok')
	assert.deepEqual(real.map((e) => e.input.file).sort(), [...batch].sort())
	for (const e of real) assert.deepEqual(e.storagePaths, [`social/${MONTH}/${e.input.file}`])
	assert.ok(audit.some((e) => e.dryRun === true && e.result === 'ok'))
	assert.ok(audit.some((e) => e.result === 'refused' && e.code === 'VIDEO_HDR'))
	assert.ok(!audit.some((e) => JSON.stringify(e).includes('token=')), 'no URL with a token in the log')
})

const outsideSocialAfter = (await allObjects()).filter((n) => !n.startsWith('social/'))
check('nothing outside social/ was created, changed or removed', () => assert.deepEqual(outsideSocialAfter, outsideSocialBefore))
await client.close()
console.log(`social flow: ${passed} checks passed`)
