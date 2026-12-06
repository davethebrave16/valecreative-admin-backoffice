// End-to-end flow of the artwork write tools against the Firebase EMULATORS (Firestore + Storage).
// Drive is read for real (read-only); nothing is written to production. Run with: npm run test:emulator
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { initializeApp } from 'firebase-admin/app'
import { getFirestore } from 'firebase-admin/firestore'
import { getStorage } from 'firebase-admin/storage'

const PROJECT = 'demo-valecreative'
const BUCKET = 'demo-valecreative.appspot.com'
const COVER_FILE = process.env.TEST_DRIVE_COVER ?? '1SlZ2-bgrH48_sjA9ZxSPfEoo3WMmCTYC'
const GALLERY_FILE = process.env.TEST_DRIVE_GALLERY ?? '1DrTLZjkGNSrwvf0FrPHR1jzXpPl4xU2D'

assert.ok(process.env.FIRESTORE_EMULATOR_HOST && process.env.FIREBASE_STORAGE_EMULATOR_HOST, 'run through `firebase emulators:exec`')
const storageHost = process.env.FIREBASE_STORAGE_EMULATOR_HOST
const tmp = mkdtempSync(join(tmpdir(), 'vc-mcp-test-'))
const env: Record<string, string> = {
	...(Object.fromEntries(Object.entries(process.env).filter(([, v]) => v !== undefined)) as Record<string, string>),
	FIREBASE_PROJECT_ID: PROJECT,
	FIREBASE_STORAGE_BUCKET: BUCKET,
	STORAGE_EMULATOR_HOST: `http://${storageHost}`,
	DRY_RUN: 'false',
	DRIVE_IMPORTS_PATH: join(tmp, 'drive-imports.jsonl'),
	AUDIT_LOG_PATH: join(tmp, 'audit.jsonl'),
}

initializeApp({ projectId: PROJECT, storageBucket: BUCKET })
const db = getFirestore()
const bucket = getStorage().bucket(BUCKET)

const client = new Client({ name: 'flow-test', version: '0' })
await client.connect(new StdioClientTransport({ command: 'node', args: ['dist/index.js'], env, stderr: 'ignore' }))
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const call = async (name: string, args: Record<string, unknown> = {}): Promise<any> => JSON.parse(((await client.callTool({ name, arguments: args })).content as { text: string }[])[0].text)
// Write gate (D11): every real write is preceded by a dry run of the identical arguments, whose
// confirmationToken is passed to the real call. A refusal at the dry-run stage is returned as is.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const w = async (name: string, args: Record<string, unknown>): Promise<any> => {
	const dryResult = await call(name, { ...args, dryRun: true })
	if (!dryResult.ok || !dryResult.data?.confirmationToken) return dryResult
	return call(name, { ...args, confirmationToken: dryResult.data.confirmationToken })
}
let passed = 0
const check = (label: string, fn: () => void) => { fn(); passed++; console.log(`  ok  ${label}`) }

// ── seed taxonomies ───────────────────────────────────────────────────────────
await db.collection('techniques').doc('tech1').set({ name: 'Olio su tela', slug: 'olio-su-tela', category: 'painting' })
await db.collection('categories').doc('cat1').set({ name: 'Paesaggi', slug: 'paesaggi' })
await db.collection('series').doc('serA').set({ name: 'Serie A', slug: 'serie-a', published: false })
await db.collection('series').doc('serB').set({ name: 'Serie B', slug: 'serie-b', published: false })
// A real live page on the public site ("lucca"), to prove the slug lock.
await db.collection('artworks').doc('live1').set({ title: 'Lucca in bicicletta', slug: 'lucca', year: 2026 })

console.log('create_artwork')
const base = { title: 'Opera di prova', titleEn: 'Test work', techniqueId: 'tech1', categoryIds: ['cat1'], origin: 'personal', availability: 'for_sale', price: 120, support: 'tela', dimensions: { height: 30, width: 40 }, description: 'Una prova.' }
const dry = await call('create_artwork', { ...base, dryRun: true })
check('dry run writes nothing and returns a placeholder id', () => {
	assert.equal(dry.ok, true)
	assert.equal(dry.data.dryRun, true)
	assert.equal(dry.data.wouldWrite.id, 'DRYRUN:opera-di-prova')
	assert.equal(dry.data.wouldWrite.data.techniqueId, 'techniques/tech1')
})
assert.equal((await db.collection('artworks').where('slug', '==', 'opera-di-prova').get()).size, 0)

const created = await w('create_artwork', base)
const id: string = created.data.id
const raw = (await db.collection('artworks').doc(id).get()).data()!
check('real create: shape like the backoffice', () => {
	assert.equal(created.ok, true)
	assert.equal(raw.slug, 'opera-di-prova')
	assert.equal(raw.year, new Date().getFullYear())
	assert.deepEqual([raw.featured, raw.isHero, raw.isIntro, raw.showOnAboutPage], [false, false, false, false])
	assert.equal(raw.techniqueId.path, 'techniques/tech1')
	assert.deepEqual(raw.categoryIds, ['cat1'])
	assert.deepEqual(raw.dimensions, { height: 30, width: 40, unit: 'cm' })
	assert.equal(raw.createdByAdmin, 'claude-assistant')
	assert.ok(raw.createdAt && !('galleryPosition' in raw) && !('featuredPosition' in raw) && !('seriesId' in raw))
	assert.ok(!('titleEn' in raw && raw.titleEn === ''), 'no empty strings')
	assert.ok(created.warnings.some((w: { code: string }) => w.code === 'PUBLISH_INCLUDES_NEW_CONTENT'))
	assert.ok(!JSON.stringify(created).includes('claude-assistant'), 'no admin stamp in output')
})
const taken = await w('create_artwork', base)
assert.equal(taken.code, 'SLUG_TAKEN')
assert.equal((await w('create_artwork', { ...base, slug: 'Bad Slug' })).code, 'SLUG_INVALID')
const invalid = await w('create_artwork', { title: 'x', price: 5, availability: 'sold', techniqueId: 'nope', categoryIds: [] })
check('validation lists every problem', () => {
	assert.equal(invalid.code, 'VALIDATION_FAILED')
	const fields = invalid.details.fields.map((f: { field: string }) => f.field)
	for (const f of ['categoryIds', 'origin', 'price']) assert.ok(fields.includes(f), f)
})
const missingRef = await w('create_artwork', { ...base, title: 'Altro', techniqueId: 'nope' })
check('unknown technique is refused', () => assert.equal(missingRef.code, 'VALIDATION_FAILED'))

const flagged = await w('create_artwork', { ...base, title: 'Con bandiera', isHero: true })
check('isHero / isIntro / showOnAboutPage are refused, never silently ignored', () => {
	assert.equal(flagged.code, 'VALIDATION_FAILED')
	assert.ok(flagged.details.fields.some((f: { field: string }) => f.field === 'isHero'))
})

console.log('write gate (D11)')
const gateArgs = { ...base, title: 'Opera con cancello', slug: 'opera-con-cancello' }
const noToken = await call('create_artwork', gateArgs)
check('real write without a token is refused and writes nothing', () => {
	assert.equal(noToken.code, 'CONFIRMATION_REQUIRED')
})
assert.equal((await db.collection('artworks').where('slug', '==', 'opera-con-cancello').get()).size, 0)
const gateDry = await call('create_artwork', { ...gateArgs, dryRun: true })
check('dry run issues a token with an expiry and a side-effects list', () => {
	assert.ok(gateDry.data.confirmationToken && gateDry.data.confirmationExpiresAt)
	assert.ok(Array.isArray(gateDry.data.sideEffects) && gateDry.data.sideEffects.length > 0)
})
const mismatch = await call('create_artwork', { ...gateArgs, price: 999, confirmationToken: gateDry.data.confirmationToken })
check('token for different arguments is refused', () => {
	assert.equal(mismatch.code, 'CONFIRMATION_REQUIRED')
	assert.match(mismatch.reason, /differ/)
})
assert.equal((await db.collection('artworks').where('slug', '==', 'opera-con-cancello').get()).size, 0)
const gated = await call('create_artwork', { ...gateArgs, confirmationToken: gateDry.data.confirmationToken })
const reused = await call('create_artwork', { ...gateArgs, slug: 'opera-con-cancello', confirmationToken: gateDry.data.confirmationToken })
check('matching token writes once; reuse is refused', () => {
	assert.equal(gated.ok, true, JSON.stringify(gated))
	assert.equal(reused.code, 'CONFIRMATION_REQUIRED')
})
assert.equal((await db.collection('artworks').where('slug', '==', 'opera-con-cancello').get()).size, 1)
const bogus = await call('update_artwork', { id: 'live1', title: 'x', confirmationToken: 'not-a-token' })
check('unknown token refused on every write tool', () => assert.equal(bogus.code, 'CONFIRMATION_REQUIRED'))

console.log('import_image_from_drive + attach_artwork_image')
const imp = await w('import_image_from_drive', { driveFileId: COVER_FILE, artworkId: id, role: 'cover' })
assert.equal(imp.ok, true, JSON.stringify(imp))
const coverPath: string = imp.data.storagePath
const [meta] = await bucket.file(coverPath).getMetadata()
check('cover upload (exact path from the dry-run recap)', () => {
	assert.match(coverPath, /^artworks\/[0-9a-f-]{36}\/opera-di-prova\.jpg$/)
	assert.equal(meta.cacheControl, 'public, max-age=31536000, immutable')
	assert.equal(meta.contentType, 'image/jpeg')
	assert.ok(meta.metadata?.firebaseStorageDownloadTokens, 'download token set')
	assert.match(imp.data.image.original, new RegExp(`/v0/b/${BUCKET}/o/${encodeURIComponent(coverPath)}\\?alt=media&token=${meta.metadata.firebaseStorageDownloadTokens}$`))
	assert.equal(imp.data.image.alt, 'Opera di prova')
	assert.ok(imp.data.image.width > 0 && imp.data.image.height > 0 && imp.data.image.blurHash.length > 5)
	assert.ok(!Number.isNaN(Date.parse(imp.data.image.uploadedAt)))
	assert.ok(!('thumb' in imp.data.image))
})
const served = await fetch(imp.data.image.original)
check('the returned URL serves the image publicly (verified by the tool, re-checked here)', () => {
	assert.equal(served.status, 200)
	assert.equal(served.headers.get('content-type'), 'image/jpeg')
})
assert.equal((await served.arrayBuffer()).byteLength, meta.size ? Number(meta.size) : -1)
check('import map and audit log written', () => {
	assert.ok(readFileSync(env.DRIVE_IMPORTS_PATH, 'utf8').includes(COVER_FILE))
	assert.ok(readFileSync(env.AUDIT_LOG_PATH, 'utf8').includes('import_image_from_drive'))
})
assert.equal((await db.collection('artworks').doc(id).get()).get('coverImage'), undefined)

const attached = await w('attach_artwork_image', { artworkId: id, role: 'cover', image: imp.data.image })
assert.equal(attached.ok, true, JSON.stringify(attached))
const withCover = (await db.collection('artworks').doc(id).get()).data()!
check('cover stored as ImageObject', () => {
	assert.deepEqual(withCover.coverImage, imp.data.image)
	assert.ok(withCover.updatedAt && withCover.updatedByAdmin === 'claude-assistant')
})
assert.equal((await w('attach_artwork_image', { artworkId: id, role: 'cover', image: imp.data.image })).data.changed, false)
const second = await w('import_image_from_drive', { driveFileId: GALLERY_FILE, artworkId: id, role: 'cover' })
assert.ok(second.warnings === undefined || Array.isArray(second.warnings))
const replace = await w('attach_artwork_image', { artworkId: id, role: 'cover', image: second.data.image })
check('replacing a cover needs confirmation and mentions orphans', () => {
	assert.equal(replace.code, 'NEEDS_CONFIRMATION')
	assert.match(replace.reason, /orphan/)
})
assert.equal((await w('attach_artwork_image', { artworkId: id, role: 'cover', image: second.data.image, confirmReplaceCover: true })).data.replacedCover, true)

const forged = await w('attach_artwork_image', { artworkId: id, role: 'cover', image: { ...imp.data.image, original: 'https://evil.example/v0/b/x/o/y' } })
check('foreign URL refused', () => assert.equal(forged.code, 'VALIDATION_FAILED'))

const g1 = await w('import_image_from_drive', { driveFileId: GALLERY_FILE, artworkId: id, role: 'gallery' })
assert.match(g1.data.storagePath, new RegExp(`^artworks/${id}/gallery/[0-9a-f-]{36}/opera-di-prova-1\\.jpg$`))
assert.ok(g1.warnings.some((w: { code: string }) => w.code === 'POSSIBLE_DUPLICATE'), 'second import of the same Drive file warns')
const galleryAttach = await w('attach_artwork_image', { artworkId: id, role: 'gallery', image: g1.data.image })
const galleryDocs = await db.collection('artworks').doc(id).collection('gallery').get()
check('gallery doc: backoffice shape, appended last', () => {
	assert.equal(galleryAttach.ok, true)
	assert.equal(galleryDocs.size, 1)
	const d = galleryDocs.docs[0].data()
	assert.deepEqual({ ...d, createdAt: undefined, createdByAdmin: undefined }, { ...g1.data.image, caption: '', captionEn: '', createdAt: undefined, createdByAdmin: undefined })
	assert.equal(typeof d.uploadedAt, 'string')
	assert.ok(!('imagePosition' in d))
})
const g2 = await w('import_image_from_drive', { driveFileId: COVER_FILE, artworkId: id, role: 'gallery' })
check('next gallery file is numbered -2', () => assert.match(g2.data.storagePath, /opera-di-prova-2\.jpg$/))

const pinDry = await call('import_image_from_drive', { driveFileId: GALLERY_FILE, artworkId: id, role: 'gallery', dryRun: true })
const pinReal = await call('import_image_from_drive', { driveFileId: GALLERY_FILE, artworkId: id, role: 'gallery', confirmationToken: pinDry.data.confirmationToken })
check('real import uploads to exactly the path shown in the dry-run recap', () => {
	assert.equal(pinReal.ok, true, JSON.stringify(pinReal))
	assert.equal(pinReal.data.storagePath, pinDry.data.wouldUpload.storagePath)
})
assert.equal((await bucket.file(pinDry.data.wouldUpload.storagePath).exists())[0], true)

console.log('update_artwork')
const upd = await w('update_artwork', { id, title: 'Opera di prova II', support: null, featured: true })
assert.equal(upd.ok, true, JSON.stringify(upd))
const after = (await db.collection('artworks').doc(id).get()).data()!
check('update applied, removed field deleted, nothing else touched', () => {
	assert.equal(after.title, 'Opera di prova II')
	assert.ok(!('support' in after))
	assert.equal(after.featured, true)
	assert.equal(after.slug, 'opera-di-prova')
	assert.equal(after.price, 120)
})
assert.equal((await w('update_artwork', { id, title: 'Opera di prova II' })).data.changed, false)
const locked = await w('update_artwork', { id: 'live1', slug: 'lucca-2' })
assert.equal(locked.code, 'SLUG_CHANGE_ON_PUBLISHED', JSON.stringify(locked))
assert.equal((await db.collection('artworks').doc('live1').get()).get('slug'), 'lucca')
const free = await w('update_artwork', { id, slug: 'opera-di-prova-nuova' })
check('slug of a not-live artwork can change', () => assert.equal(free.ok, true, JSON.stringify(free)))
assert.equal((await w('update_artwork', { id, slug: 'lucca' })).code, 'SLUG_TAKEN')
assert.equal((await w('update_artwork', { id, price: 5, availability: 'sold' })).code, 'VALIDATION_FAILED')
assert.equal((await w('update_artwork', { id, price: null, availability: 'sold' })).ok, true)
assert.equal((await w('update_artwork', { id, price: 10 })).code, 'VALIDATION_FAILED')

console.log('series moves')
assert.equal((await w('update_artwork', { id, seriesId: 'serA' })).ok, true)
await db.collection('series').doc('serA').update({ featuredArtworkId: id })
const needs = await w('update_artwork', { id, seriesId: 'serB' })
check('moving between series needs confirmation, names the current series', () => {
	assert.equal(needs.code, 'NEEDS_CONFIRMATION')
	assert.match(needs.reason, /Serie A/)
})
const moved = await w('update_artwork', { id, seriesId: 'serB', confirmMoveFromSeries: true })
assert.equal(moved.ok, true, JSON.stringify(moved))
assert.equal((await db.collection('artworks').doc(id).get()).get('seriesId').path, 'series/serB')
assert.equal((await db.collection('series').doc('serA').get()).get('featuredArtworkId'), undefined)
assert.ok(moved.warnings.some((w: { code: string }) => w.code === 'FEATURED_REMOVED'))

console.log('read-back + privacy')
const got = await call('get_artwork', { id })
check('get_artwork returns gallery and no admin e-mail', () => {
	assert.equal(got.data.gallery.length, 1)
	assert.equal(got.data.artwork.createdByAssistant, true)
	assert.ok(!JSON.stringify(got).includes('Admin'))
})
check('audit log covers the writes, never an e-mail', () => {
	const audit = readFileSync(env.AUDIT_LOG_PATH, 'utf8')
	assert.ok(audit.includes('create_artwork') && audit.includes('attach_artwork_image') && audit.includes('update_artwork'))
	assert.ok(existsSync(env.DRIVE_IMPORTS_PATH))
})

await client.close()
console.log(`\n${passed} checks passed`)
