// Unit tests for the anonymous download-URL verification, with a fake fetch.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { verifyPublicDownload } from '../src/downloadCheck.js'

const bytes = Buffer.from('fake image bytes')
const expected = { contentType: 'image/jpeg', sizeBytes: bytes.length, md5: createHash('md5').update(bytes).digest('hex') }
const response = (body: Buffer, status = 200, contentType: string | null = 'image/jpeg') =>
	new Response(new Uint8Array(body), { status, headers: contentType ? { 'content-type': contentType } : {} })
const fakeFetch = (...steps: (Response | Error)[]) => {
	const calls: RequestInit[] = []
	const impl = (async (_url: string, init?: RequestInit) => {
		calls.push(init ?? {})
		const step = steps.shift()
		if (!step) throw new Error('unexpected extra request')
		if (step instanceof Error) throw step
		return step
	}) as unknown as typeof fetch
	return { impl, calls }
}
const check = async (label: string, fetcher: ReturnType<typeof fakeFetch>, wantOk: boolean, problem?: RegExp) => {
	const result = await verifyPublicDownload('https://example.test/img', expected, fetcher.impl)
	assert.equal(result.ok, wantOk, `${label}: ${JSON.stringify(result)}`)
	if (!result.ok && problem) assert.match(result.problem, problem, label)
	console.log(`  ok  ${label}`)
	return fetcher
}

const good = await check('200 + right type, size and md5 passes', fakeFetch(response(bytes)), true)
assert.equal(good.calls[0].credentials, 'omit', 'the request carries no credentials')
assert.equal(good.calls[0].method, 'GET')
await check('content-type with parameters is accepted', fakeFetch(response(bytes, 200, 'image/jpeg; charset=binary')), true)
await check('403 fails (not public)', fakeFetch(response(Buffer.from('denied'), 403)), false, /HTTP 403/)
await check('404 fails', fakeFetch(response(Buffer.from(''), 404)), false, /HTTP 404/)
await check('wrong content-type fails', fakeFetch(response(bytes, 200, 'application/octet-stream')), false, /content-type/)
await check('missing content-type fails', fakeFetch(response(bytes, 200, null)), false, /missing/)
await check('wrong size fails', fakeFetch(response(Buffer.from('short'))), false, /bytes instead of/)
await check('same size but different bytes fails (md5)', fakeFetch(response(Buffer.from('FAKE IMAGE BYTES'))), false, /md5/)
const retried = await check('a network error is retried once and can recover', fakeFetch(new Error('ECONNRESET'), response(bytes)), true)
assert.equal(retried.calls.length, 2)
await check('a 503 is retried once and can recover', fakeFetch(response(Buffer.from(''), 503), response(bytes)), true)
const twice = await check('two network errors fail', fakeFetch(new Error('boom'), new Error('boom')), false, /request failed/)
assert.equal(twice.calls.length, 2)
const definitive = await check('a definitive failure is not retried', fakeFetch(response(Buffer.from('x'), 403)), false)
assert.equal(definitive.calls.length, 1)
console.log('downloadCheck: OK')
