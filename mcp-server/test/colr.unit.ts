// Unit tests for the MP4 colr parser (src/colr.ts), on synthetic files (test/mp4Fixture.ts).
import assert from 'node:assert/strict'
import { bufferSource, classifyColour, parseMp4Colour } from '../src/colr.js'
import { colrIcc, colrNclc, colrNclx, hlgMp4, makeMp4, pqMp4, sdrMp4, box } from './mp4Fixture.js'

const parse = (buffer: Buffer) => parseMp4Colour(bufferSource(buffer))
let passed = 0
const check = async (label: string, fn: () => Promise<void> | void) => {
	await fn()
	passed++
	console.log(`  ok  ${label}`)
}

console.log('classification')
await check('BT.709 / BT.709 is SDR; BT.2020 primaries, PQ or HLG are HDR', () => {
	assert.equal(classifyColour(1, 1), 'sdr')
	assert.equal(classifyColour(6, 6), 'sdr')
	assert.equal(classifyColour(12, 13), 'sdr') // Display P3 with sRGB transfer: wide gamut but not HDR
	assert.equal(classifyColour(9, 1), 'hdr')
	assert.equal(classifyColour(9, 14), 'hdr')
	assert.equal(classifyColour(1, 16), 'hdr')
	assert.equal(classifyColour(1, 18), 'hdr')
})

console.log('parseMp4Colour')
await check('SDR nclx', async () => {
	const result = await parse(sdrMp4())
	assert.equal(result.verdict, 'sdr')
	assert.deepEqual([result.colourType, result.primaries, result.transfer, result.matrix, result.fullRange], ['nclx', 1, 1, 1, false])
})
await check('full-range flag is read from the top bit', async () => {
	assert.equal((await parse(makeMp4({ colr: colrNclx(1, 1, 1, true) }))).fullRange, true)
})
await check('PQ / BT.2020 is HDR and says why', async () => {
	const result = await parse(pqMp4())
	assert.equal(result.verdict, 'hdr')
	assert.match(result.summary, /PQ/)
	assert.match(result.summary, /BT\.2020/)
})
await check('HLG is HDR', async () => assert.equal((await parse(hlgMp4())).verdict, 'hdr'))
await check('BT.2020 primaries with an SDR transfer is HDR (primaries rule)', async () => assert.equal((await parse(makeMp4({ colr: colrNclx(9, 1, 9) }))).verdict, 'hdr'))
await check('PQ transfer with BT.709 primaries is HDR (transfer rule)', async () => assert.equal((await parse(makeMp4({ colr: colrNclx(1, 16, 1) }))).verdict, 'hdr'))
await check('QuickTime nclc is read like nclx', async () => {
	const result = await parse(makeMp4({ colr: colrNclc(9, 18, 9) }))
	assert.equal(result.verdict, 'hdr')
	assert.equal(result.colourType, 'nclc')
	assert.equal(result.fullRange, undefined)
})
await check('missing colr is unknown, not a verdict', async () => {
	const result = await parse(makeMp4())
	assert.equal(result.verdict, 'unknown')
	assert.equal(result.colourType, undefined)
	assert.match(result.summary, /No colr/)
})
await check('an ICC-only colr is unknown', async () => {
	const result = await parse(makeMp4({ colr: colrIcc() }))
	assert.equal(result.verdict, 'unknown')
	assert.equal(result.colourType, 'icc')
})
await check('moov after the media data (found without reading the media)', async () => {
	assert.equal((await parse(pqMp4({ moovAtEnd: true, mediaBytes: 5_000_000 }))).verdict, 'hdr')
	assert.equal((await parse(sdrMp4({ moovAtEnd: true, mediaBytes: 5_000_000 }))).verdict, 'sdr')
})
await check('64-bit media box size', async () => {
	assert.equal((await parse(pqMp4({ moovAtEnd: true, largeMdat: true }))).verdict, 'hdr')
	assert.equal((await parse(sdrMp4({ moovAtEnd: true, largeMdat: true }))).verdict, 'sdr')
})
await check('an audio track before the video one is ignored (its own colr does not count)', async () => {
	assert.equal((await parse(sdrMp4({ audioFirst: true }))).verdict, 'sdr')
	assert.equal((await parse(makeMp4({ audioFirst: true }))).verdict, 'unknown')
})
await check('reads only box headers and moov, not the media data', async () => {
	const file = sdrMp4({ moovAtEnd: true, mediaBytes: 2_000_000 })
	let bytesRead = 0
	await parseMp4Colour({ size: file.length, read: async (offset, length) => ((bytesRead += length), file.subarray(offset, offset + length)) })
	assert.ok(bytesRead < 10_000, `read ${bytesRead} bytes`)
})
await check('damaged input never throws', async () => {
	const good = pqMp4({ moovAtEnd: true }) // truncating the end cuts the moov box off
	for (const bad of [Buffer.alloc(0), Buffer.from('not a video at all'), good.subarray(0, 20), good.subarray(0, good.length - 30), Buffer.concat([box('ftyp', Buffer.alloc(8)), Buffer.from([0, 0, 0, 2, 0x6d, 0x6f, 0x6f, 0x76])])]) {
		assert.equal((await parse(bad)).verdict, 'unknown')
	}
})

console.log(`colr unit tests: ${passed} passed`)
