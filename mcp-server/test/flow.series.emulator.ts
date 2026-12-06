// Series write tools against the Firebase EMULATORS (nothing reaches production). Run via `npm run test:emulator`.
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { initializeApp } from 'firebase-admin/app'
import { getFirestore } from 'firebase-admin/firestore'

const PROJECT = 'demo-valecreative'
const BUCKET = 'demo-valecreative.appspot.com'
assert.ok(process.env.FIRESTORE_EMULATOR_HOST && process.env.FIREBASE_STORAGE_EMULATOR_HOST, 'run through `firebase emulators:exec`')
const tmp = mkdtempSync(join(tmpdir(), 'vc-mcp-series-'))
const env: Record<string, string> = {
	...(Object.fromEntries(Object.entries(process.env).filter(([, v]) => v !== undefined)) as Record<string, string>),
	FIREBASE_PROJECT_ID: PROJECT,
	FIREBASE_STORAGE_BUCKET: BUCKET,
	DRY_RUN: 'false',
	DRIVE_IMPORTS_PATH: join(tmp, 'drive-imports.jsonl'),
	AUDIT_LOG_PATH: join(tmp, 'audit.jsonl'),
}

initializeApp({ projectId: PROJECT, storageBucket: BUCKET })
const db = getFirestore()
const client = new Client({ name: 'series-test', version: '0' })
await client.connect(new StdioClientTransport({ command: 'node', args: ['dist/index.js'], env, stderr: 'ignore' }))
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const call = async (name: string, args: Record<string, unknown> = {}): Promise<any> => JSON.parse(((await client.callTool({ name, arguments: args })).content as { text: string }[])[0].text)
// Write gate: dry run, then the real call with the token. A refusal at the dry-run stage is returned as is.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const w = async (name: string, args: Record<string, unknown>): Promise<any> => {
	const dryResult = await call(name, { ...args, dryRun: true })
	if (!dryResult.ok || !dryResult.data?.confirmationToken) return dryResult
	return call(name, { ...args, confirmationToken: dryResult.data.confirmationToken })
}
let passed = 0
const check = (label: string, fn: () => void) => { fn(); passed++; console.log(`  ok  ${label}`) }
const codes = (r: { warnings?: { code: string }[] }) => (r.warnings ?? []).map((x) => x.code)
const art = (id: string, extra: Record<string, unknown> = {}) => db.collection('artworks').doc(id).set({ title: `Opera ${id}`, slug: `opera-${id}`, year: 2020, ...extra })

// ── seed ──────────────────────────────────────────────────────────────────────
await Promise.all(['a1', 'a2', 'a3', 'a4'].map((id) => art(id)))
await db.collection('series').doc('other').set({ name: 'Altra serie', slug: 'altra-serie', published: false, featuredArtworkId: 'a3' })
await db.collection('artworks').doc('a3').update({ seriesId: db.collection('series').doc('other') })
// Unpublished flag but the page /it/series/lucca-e-i-suoi-eroi is LIVE on the real public site.
await db.collection('series').doc('liveSeries').set({ name: 'Lucca e i suoi eroi', slug: 'lucca-e-i-suoi-eroi', published: false })

console.log('create_series')
const dry = await call('create_series', { name: 'Serie di prova', dryRun: true })
check('dry run: token, unpublished, order 0, derived slug, nothing written', () => {
	assert.equal(dry.ok, true)
	assert.equal(dry.data.wouldWrite.data.slug, 'serie-di-prova')
	assert.equal(dry.data.wouldWrite.data.published, false)
	assert.equal(dry.data.wouldWrite.data.order, 0)
	assert.ok(dry.data.confirmationToken && dry.data.sideEffects.length > 0)
})
assert.equal((await db.collection('series').where('slug', '==', 'serie-di-prova').get()).size, 0)
const created = await w('create_series', { name: 'Serie di prova', nameEn: 'Test series', description: 'Breve descrizione.', intro: 'Primo paragrafo.\n\nSecondo paragrafo.' })
const sid: string = created.data.id
const rawSeries = (await db.collection('series').doc(sid).get()).data()!
check('real create: backoffice shape, stamps, no empty strings', () => {
	assert.equal(created.ok, true, JSON.stringify(created))
	assert.deepEqual([rawSeries.slug, rawSeries.published, rawSeries.order], ['serie-di-prova', false, 0])
	assert.equal(rawSeries.createdByAdmin, 'claude-assistant')
	assert.ok(rawSeries.createdAt && !('featuredArtworkId' in rawSeries) && !('descriptionEn' in rawSeries) && !('introEn' in rawSeries) && !('coverImage' in rawSeries))
	assert.equal(rawSeries.intro, 'Primo paragrafo.\n\nSecondo paragrafo.')
	assert.ok(!JSON.stringify(created).includes('claude-assistant'))
})
assert.equal((await w('create_series', { name: 'Serie di prova' })).code, 'SLUG_TAKEN')
assert.equal((await w('create_series', { name: 'X', slug: 'Bad Slug' })).code, 'SLUG_INVALID')
const multi = await w('create_series', { name: 'Altra', description: 'Uno.\n\nDue.' })
check('multi-paragraph SHORT description is refused', () => {
	assert.equal(multi.code, 'VALIDATION_FAILED')
	assert.match(multi.reason, /intro/)
})
assert.equal((await w('create_series', { name: 'Altra', published: true })).code, 'VALIDATION_FAILED')
assert.equal((await w('create_series', { description: 'senza nome' })).code, 'VALIDATION_FAILED')
passed++
const gateless = await call('create_series', { name: 'Senza permesso' })
check('real write without a token is refused', () => assert.equal(gateless.code, 'CONFIRMATION_REQUIRED'))
for (const [tool, args] of [['update_series', { id: sid, order: 3 }], ['set_series_artworks', { seriesId: sid, add: ['a1'] }], ['set_featured_artwork', { seriesId: sid, artworkId: null }]] as const) {
	assert.equal((await call(tool, { ...args })).code, 'CONFIRMATION_REQUIRED', tool)
}
passed++
assert.equal((await db.collection('series').where('slug', '==', 'senza-permesso').get()).size, 0)

console.log('update_series')
const upd = await w('update_series', { id: sid, intro: "Un'altra introduzione.", description: null, order: 5 })
const afterUpd = (await db.collection('series').doc(sid).get()).data()!
check('partial update; null removes a field; nothing else touched', () => {
	assert.equal(upd.ok, true, JSON.stringify(upd))
	assert.equal(afterUpd.intro, "Un'altra introduzione.")
	assert.ok(!('description' in afterUpd))
	assert.equal(afterUpd.order, 5)
	assert.equal(afterUpd.name, 'Serie di prova')
	assert.equal(afterUpd.updatedByAdmin, 'claude-assistant')
})
assert.equal((await w('update_series', { id: sid, order: 5 })).data.changed, false)
passed++
const renamed = await w('update_series', { id: sid, slug: 'serie-rinominata' })
check('slug of an unpublished, not-live series can change (and must stay unique)', () => assert.equal(renamed.ok, true, JSON.stringify(renamed)))
assert.equal((await w('update_series', { id: sid, slug: 'altra-serie' })).code, 'SLUG_TAKEN')
const liveLocked = await w('update_series', { id: 'liveSeries', slug: 'lucca-nuovo' })
check('D7: slug of a series whose page is LIVE is locked even if the flag is false', () => assert.equal(liveLocked.code, 'SLUG_CHANGE_ON_PUBLISHED', JSON.stringify(liveLocked)))
const pub = await w('update_series', { id: sid, published: true })
check('publishing warns: no artworks + missing English fields (not refusals)', () => {
	assert.equal(pub.ok, true, JSON.stringify(pub))
	assert.ok(codes(pub).includes('SERIES_EMPTY_ON_PUBLISH'))
	assert.ok(codes(pub).includes('SERIES_MISSING_EN'))
	assert.match(pub.warnings.find((x: { code: string }) => x.code === 'SERIES_MISSING_EN').reason, /introEn/)
})
const publishedLocked = await w('update_series', { id: sid, slug: 'serie-ancora-nuova' })
check('D7: slug of a published series is locked', () => assert.equal(publishedLocked.code, 'SLUG_CHANGE_ON_PUBLISHED'))
assert.equal((await w('update_series', { id: sid, published: false })).ok, true)

console.log('set_series_artworks + set_featured_artwork')
const addTwo = await w('set_series_artworks', { seriesId: sid, add: ['a1', 'a2'] })
const refPath = async (id: string) => (await db.collection('artworks').doc(id).get()).get('seriesId')?.path
assert.equal(addTwo.ok, true, JSON.stringify(addTwo))
assert.equal(await refPath('a1'), `series/${sid}`)
assert.equal(await refPath('a2'), `series/${sid}`)
assert.deepEqual(addTwo.data.added, ['a1', 'a2'])
assert.equal((await db.collection('artworks').doc('a1').get()).get('updatedByAdmin'), 'claude-assistant')
passed++
const again = await w('set_series_artworks', { seriesId: sid, add: ['a1'] })
check('adding an artwork already in the series is a no-op', () => {
	assert.equal(again.data.changed, false)
	assert.deepEqual(again.data.alreadyInSeries, ['a1'])
})
const needs = await w('set_series_artworks', { seriesId: sid, add: ['a3'] })
check('moving an artwork out of another series needs confirmation and names it', () => {
	assert.equal(needs.code, 'NEEDS_CONFIRMATION')
	assert.match(needs.reason, /Altra serie/)
	assert.equal(needs.details.moves[0].fromSeriesName, 'Altra serie')
})
assert.equal(await refPath('a3'), 'series/other')
const moved = await w('set_series_artworks', { seriesId: sid, add: ['a3'], confirmMoveFromOtherSeries: true })
check('confirmed move: ref rewritten, the other series loses its featured artwork + warning', () => {
	assert.equal(moved.ok, true, JSON.stringify(moved))
	assert.ok(codes(moved).includes('FEATURED_REMOVED'))
	assert.deepEqual(moved.data.clearsFeaturedOfSeries, ['other'])
})
assert.equal(await refPath('a3'), `series/${sid}`)
assert.equal((await db.collection('series').doc('other').get()).get('featuredArtworkId'), undefined)

const notIn = await w('set_featured_artwork', { seriesId: sid, artworkId: 'a4' })
check('featured artwork must be in the series', () => assert.equal(notIn.code, 'FEATURED_NOT_IN_SERIES'))
const feat = await w('set_featured_artwork', { seriesId: sid, artworkId: 'a2' })
check('set featured: plain string id', () => {
	assert.equal(feat.ok, true, JSON.stringify(feat))
})
assert.equal((await db.collection('series').doc(sid).get()).get('featuredArtworkId'), 'a2')
assert.equal((await w('set_featured_artwork', { seriesId: sid, artworkId: 'a2' })).data.changed, false)
passed++
const removeFeatured = await w('set_series_artworks', { seriesId: sid, remove: ['a2'] })
check('removing the featured artwork unlinks it, clears featuredArtworkId and warns', () => {
	assert.equal(removeFeatured.ok, true, JSON.stringify(removeFeatured))
	assert.ok(codes(removeFeatured).includes('FEATURED_REMOVED'))
})
assert.equal(await refPath('a2'), undefined)
assert.equal((await db.collection('series').doc(sid).get()).get('featuredArtworkId'), undefined)
const overlap = await w('set_series_artworks', { seriesId: sid, add: ['a4'], remove: ['a4'] })
const unknown = await w('set_series_artworks', { seriesId: sid, add: ['nope'] })
check('same id in add and remove, and unknown ids, are refused', () => {
	assert.equal(overlap.code, 'VALIDATION_FAILED')
	assert.equal(unknown.code, 'VALIDATION_FAILED')
})
assert.equal((await w('set_featured_artwork', { seriesId: sid, artworkId: 'a1' })).ok, true)
assert.equal((await w('set_featured_artwork', { seriesId: sid, artworkId: null })).ok, true)
assert.equal((await db.collection('series').doc(sid).get()).get('featuredArtworkId'), undefined)
passed++

console.log('chunking at 500')
await db.collection('series').doc('big').set({ name: 'Grande', slug: 'grande', published: false })
for (let start = 0; start < 505; start += 250) {
	const batch = db.batch()
	for (let i = start; i < Math.min(start + 250, 505); i++) batch.set(db.collection('artworks').doc(`bulk${i}`), { title: `Bulk ${i}`, slug: `bulk-${i}`, year: 2020 })
	await batch.commit()
}
const bigIds = Array.from({ length: 505 }, (_, i) => `bulk${i}`)
const bigDry = await call('set_series_artworks', { seriesId: 'big', add: bigIds, dryRun: true })
check('505 links are planned as 2 batches (500 + 5) in one recap', () => {
	assert.equal(bigDry.data.writes, 505)
	assert.equal(bigDry.data.batches, 2)
})
const big = await call('set_series_artworks', { seriesId: 'big', add: bigIds, confirmationToken: bigDry.data.confirmationToken })
check('505 links written, all as references', () => assert.equal(big.ok, true, JSON.stringify(big)))
assert.equal((await db.collection('artworks').where('seriesId', '==', db.collection('series').doc('big')).get()).size, 505)

console.log('read-back + privacy')
const got = await call('get_series', { id: sid })
check('get_series lists the linked artworks in site order and no admin e-mail', () => {
	assert.deepEqual(got.data.artworks.map((a: { id: string }) => a.id), ['a1', 'a3'])
	assert.equal(got.data.series.createdByAssistant, true)
	assert.ok(!JSON.stringify(got).includes('Admin'))
	assert.equal(got.data.listable, false)
})
await client.close()
console.log(`\n${passed} checks passed`)
