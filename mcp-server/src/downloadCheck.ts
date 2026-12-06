import { createHash } from 'node:crypto'

export interface DownloadExpectation {
	contentType: string
	sizeBytes: number
	/** Hex MD5 of the bytes that were uploaded. */
	md5: string
}

export type DownloadCheck = { ok: true } | { ok: false; problem: string }

const TIMEOUT_MS = 20_000
const RETRY_DELAY_MS = 1000

// One anonymous GET of the URL, exactly as a visitor's browser (or the site build) would do it.
const attempt = async (url: string, expected: DownloadExpectation, fetchImpl: typeof fetch): Promise<DownloadCheck & { retryable: boolean }> => {
	let res: Response
	try {
		res = await fetchImpl(url, { method: 'GET', redirect: 'follow', credentials: 'omit', signal: AbortSignal.timeout(TIMEOUT_MS) })
	} catch (error) {
		return { ok: false, retryable: true, problem: `the request failed (${error instanceof Error ? error.message : String(error)})` }
	}
	if (res.status !== 200) return { ok: false, retryable: res.status >= 500, problem: `it answered HTTP ${res.status} instead of 200` }
	const contentType = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()
	if (contentType !== expected.contentType.toLowerCase()) return { ok: false, retryable: false, problem: `its content-type is "${contentType || 'missing'}" instead of "${expected.contentType}"` }
	let body: Buffer
	try {
		body = Buffer.from(await res.arrayBuffer())
	} catch (error) {
		return { ok: false, retryable: true, problem: `the download was interrupted (${error instanceof Error ? error.message : String(error)})` }
	}
	if (body.length !== expected.sizeBytes) return { ok: false, retryable: false, problem: `it returned ${body.length} bytes instead of ${expected.sizeBytes}` }
	if (createHash('md5').update(body).digest('hex') !== expected.md5) return { ok: false, retryable: false, problem: 'the downloaded bytes differ from the uploaded ones (md5 mismatch)' }
	return { ok: true, retryable: false }
}

// Proves the URL we are about to hand out really serves the image publicly, with no credentials.
// Network errors and 5xx get one more try after a second; anything else is a definitive failure.
export const verifyPublicDownload = async (url: string, expected: DownloadExpectation, fetchImpl: typeof fetch = fetch): Promise<DownloadCheck> => {
	let result = await attempt(url, expected, fetchImpl)
	if (!result.ok && result.retryable) {
		await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS))
		result = await attempt(url, expected, fetchImpl)
	}
	return result.ok ? { ok: true } : { ok: false, problem: result.problem }
}
