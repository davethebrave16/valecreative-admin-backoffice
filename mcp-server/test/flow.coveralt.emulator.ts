// update_artwork.coverAlt against the Firebase EMULATORS (Firestore). Nothing touches production; no Drive access.
// Run with: npm run test:emulator
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { initializeApp } from 'firebase-admin/app'
import { getFirestore } from 'firebase-admin/firestore'

const PROJECT = 'demo-valecreative'

assert.ok(process.env.FIRESTORE_EMULATOR_HOST && process.env.FIREBASE_STORAGE_EMULATOR_HOST, 'run through `firebase emulators:exec`')
const tmp = mkdtempSync(join(tmpdir(), 'vc-coveralt-test-'))
const env: Record<string, string> = {
	...(Object.fromEntries(Object.entries(process.env).filter(([, v]) => v !== undefined)) as Record<string, string>),
	FIREBASE_PROJECT_ID: PROJECT,
	FIREBASE_STORAGE_BUCKET: `${PROJECT}.appspot.com`,
	STORAGE_EMULATOR_HOST: `http://${process.env.FIREBASE_STORAGE_EMULATOR_HOST}`,
	DRY_RUN: 'false',
	AUDIT_LOG_PATH: join(tmp, 'audit.jsonl'),
}

initializeApp({ projectId: PROJECT })
const db = getFirestore()

const client = new Client({ name: 'coveralt-test', version: '0' })
await client.connect(new StdioClientTransport({ command: 'node', args: ['dist/index.js'], env, stderr: 'ignore' }))
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const call = async (args: Record<string, unknown>): Promise<any> => JSON.parse(((await client.callTool({ name: 'update_artwork', arguments: args })).content as { text: string }[])[0].text)

let passed = 0
const check = (label: string, fn: () => void) => { fn(); passed++; console.log(`  ok  ${label}`) }

const cover = { original: 'https://example.test/cover.jpg', alt: 'Gatto', width: 800, height: 600, blurHash: 'LEHV6nWB2yk8', uploadedAt: '2026-09-01T10:00:00.000Z' }
const ref = db.collection('artworks').doc('alt1')
await ref.set({ title: 'Gatto', slug: 'gatto', availability: 'not_for_sale', coverImage: cover })
await db.collection('artworks').doc('nocover').set({ title: 'Senza', slug: 'senza', availability: 'not_for_sale' })

console.log('update_artwork coverAlt')
const alt = 'Un gatto nero seduto su un davanzale.'
const args = { id: 'alt1', coverAlt: `  ${alt}  ` }

const dry = await call({ ...args, dryRun: true })
const untouched = (await ref.get()).data()!
check('dry run lists coverImage.alt and writes nothing', () => {
	assert.deepEqual(dry.data.wouldChange, [{ field: 'coverImage.alt', from: 'Gatto', to: alt }])
	assert.ok(dry.data.confirmationToken)
	assert.deepEqual(untouched.coverImage, cover)
})

const noToken = await call(args)
const otherText = await call({ id: 'alt1', coverAlt: 'Altro testo.', confirmationToken: dry.data.confirmationToken })
check('real write needs the token of these exact arguments', () => {
	assert.equal(noToken.code, 'CONFIRMATION_REQUIRED')
	assert.equal(otherText.code, 'CONFIRMATION_REQUIRED')
})

const real = await call({ ...args, confirmationToken: dry.data.confirmationToken })
const after = (await ref.get()).data()!
check('only the alt changes; the other cover fields are preserved; stamps and audit line written', () => {
	assert.equal(real.data.changed, true, JSON.stringify(real))
	assert.deepEqual(after.coverImage, { ...cover, alt })
	assert.equal(after.title, 'Gatto')
	assert.ok(after.updatedAt && after.updatedByAdmin === 'claude-assistant')
	const last = JSON.parse(readFileSync(env.AUDIT_LOG_PATH, 'utf8').trim().split('\n').at(-1)!)
	assert.deepEqual([last.tool, last.dryRun, last.documentIds, last.result], ['update_artwork', false, ['alt1'], 'ok'])
})

const same = await call({ id: 'alt1', coverAlt: alt, dryRun: true })
check('unchanged value is a no-op without a token', () => {
	assert.equal(same.data.changed, false)
	assert.equal(same.data.confirmationToken, undefined)
})

const both = await call({ id: 'alt1', coverAlt: 'Un gatto.', title: 'Gatto nero', dryRun: true })
check('combines with other fields', () => assert.deepEqual(both.data.wouldChange.map((c: { field: string }) => c.field), ['title', 'coverImage.alt']))

const noCover = await call({ id: 'nocover', coverAlt: alt, title: 'Nuovo', dryRun: true })
check('artwork without a cover is refused', () => assert.equal(noCover.code, 'NO_COVER_IMAGE'))

for (const bad of ['', '   ', 'a'.repeat(251)]) {
	const refused = await call({ id: 'alt1', coverAlt: bad, dryRun: true })
	check(`refused: ${bad.length} characters`, () => {
		assert.equal(refused.code, 'VALIDATION_FAILED')
		assert.equal(refused.details.fields[0].field, 'coverAlt')
	})
}

await client.close()
console.log(`\n${passed} checks passed`)
