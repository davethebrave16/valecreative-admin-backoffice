import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { open } from 'node:fs/promises'
import { pipeline } from 'node:stream/promises'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { appendAudit } from '../audit.js'
import { parseMp4Colour, type ByteSource, type VideoColour } from '../colr.js'
import { isDryRun, type Config } from '../config.js'
import { issueConfirmation, normalizePayload, spendConfirmation, verifyConfirmation } from '../confirmations.js'
import { verifyPublicDownload } from '../downloadCheck.js'
import { RefusalError, ok, refuse, runTool, warn, type RefusalCode, type ToolResult, type ToolWarning } from '../errors.js'
import { getBucket } from '../firebase.js'
import {
	MAX_FILES_PER_BATCH,
	MONTH_PATTERN,
	contentMatchesType,
	currentMonth,
	destinationPath,
	fileNameProblem,
	resolveSourceFile,
	runBatch,
	socialTypeOf,
} from '../social.js'
import { CONFIRMATION_TOKEN_FIELD } from '../writes.js'
import { CACHE_CONTROL, downloadUrl } from './images.js'

const TOOL = 'upload_social_assets'
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true } as const

interface Plan {
	name: string
	destination: string
	sourcePath: string
	kind: 'image' | 'video'
	contentType: string
	sizeBytes: number
	md5: string
	colour?: VideoColour
	warnings: ToolWarning[]
}

interface Problem {
	name: string
	destination?: string
	code: RefusalCode
	reason: string
	howToProceed?: string
	existingUrl?: string
	colour?: VideoColour
}

const fileSource = async (path: string, size: number): Promise<{ source: ByteSource; close: () => Promise<void> }> => {
	const handle = await open(path, 'r')
	return {
		source: {
			size,
			read: async (offset, length) => {
				const buffer = Buffer.alloc(Math.min(length, Math.max(0, size - offset)))
				const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset)
				return buffer.subarray(0, bytesRead)
			},
		},
		close: () => handle.close(),
	}
}

const md5OfFile = async (path: string): Promise<string> => {
	const hash = createHash('md5')
	await pipeline(createReadStream(path), hash)
	return hash.digest('hex')
}

// The public URL of an object that is already in Storage (its own download token when it has one).
const existingObjectUrl = async (config: Config, destination: string): Promise<string> => {
	const [metadata] = await getBucket(config).file(destination).getMetadata()
	const token = String(metadata.metadata?.firebaseStorageDownloadTokens ?? '').split(',')[0].trim()
	return downloadUrl(config, destination, token || undefined)
}

// Everything that can be checked without writing: name, type, size, content, HDR, and whether the object exists.
const inspect = async (config: Config, month: string, name: string): Promise<Plan | Problem> => {
	const nameProblem = fileNameProblem(name)
	if (nameProblem) return { name, code: 'VALIDATION_FAILED', reason: nameProblem }
	const destination = destinationPath(month, name)
	const type = socialTypeOf(name)
	if (!type) return { name, destination, code: 'VALIDATION_FAILED', reason: `"${name}" has an unsupported type: only .jpg, .jpeg, .png and .mp4 are uploaded.`, howToProceed: 'Export the file as JPEG, PNG or MP4.' }

	const source = await resolveSourceFile(config.socialSourceDir, month, name)
	if (!source.ok) return { name, destination, code: 'VALIDATION_FAILED', reason: source.problem }
	if (source.sizeBytes === 0) return { name, destination, code: 'VALIDATION_FAILED', reason: `"${name}" is empty.` }
	if (source.sizeBytes > type.maxBytes) {
		return { name, destination, code: 'VALIDATION_FAILED', reason: `"${name}" is ${(source.sizeBytes / 1048576).toFixed(1)} MB; the limit for ${type.kind === 'image' ? 'images' : 'videos'} is ${type.maxBytes / 1048576} MB.`, howToProceed: 'Export a smaller file.' }
	}

	const warnings: ToolWarning[] = []
	let colour: VideoColour | undefined
	const opened = await fileSource(source.path, source.sizeBytes)
	try {
		if (!contentMatchesType(type, name, await opened.source.read(0, 16))) {
			return { name, destination, code: 'VALIDATION_FAILED', reason: `The content of "${name}" is not what its extension says (${type.contentType}${type.kind === 'video' ? ', and QuickTime .mov files are not accepted' : ''}).`, howToProceed: 'Export the file again in the right format.' }
		}
		if (type.kind === 'video') colour = await parseMp4Colour(opened.source)
	} finally {
		await opened.close()
	}
	if (colour?.verdict === 'hdr') return { name, destination, code: 'VIDEO_HDR', reason: `"${name}" is HDR and Meta rejects HDR video. ${colour.summary}.`, howToProceed: refuse('VIDEO_HDR').howToProceed, colour }
	if (colour?.verdict === 'unknown') warnings.push(warn('VIDEO_COLOR_UNKNOWN', { reason: `"${name}": ${colour.summary} It could not be checked for HDR here.` }))

	if ((await getBucket(config).file(destination).exists())[0]) {
		return { name, destination, code: 'ALREADY_EXISTS', reason: `${destination} already exists in Storage; uploads never overwrite.`, howToProceed: 'Use the existing URL for the post, or rename the new file.', existingUrl: await existingObjectUrl(config, destination), ...(colour ? { colour } : {}) }
	}

	return { name, destination, sourcePath: source.path, kind: type.kind, contentType: type.contentType, sizeBytes: source.sizeBytes, md5: await md5OfFile(source.path), ...(colour ? { colour } : {}), warnings }
}

const isProblem = (result: Plan | Problem): result is Problem => 'code' in result

const hdrView = (plan: Plan | Problem): unknown => {
	if (!plan.colour) return 'not applicable (image)'
	const { verdict, summary, primaries, transfer, matrix, colourType } = plan.colour
	return { verdict, summary, ...(colourType ? { colourType, primaries, transfer, matrix } : {}) }
}

const describe = (plan: Plan) => ({ name: plan.name, kind: plan.kind, contentType: plan.contentType, sizeBytes: plan.sizeBytes, destination: plan.destination, hdr: hdrView(plan) })

const auditFile = (config: Config, name: string, month: string, dryRun: boolean, result: 'ok' | 'refused' | 'error', destination?: string, code?: string): void =>
	appendAudit(config, { tool: TOOL, input: { file: name, month }, dryRun, ...(destination ? { storagePaths: [destination] } : {}), result, ...(code ? { code } : {}) })

// Uploads ONE file: never overwrites (ifGenerationMatch: 0), sets Cache-Control and a download token, checks the
// stored token and md5, then proves the URL serves the exact bytes to an anonymous visitor.
const uploadOne = async (config: Config, plan: Plan): Promise<{ url: string }> => {
	const downloadToken = randomUUID()
	const file = getBucket(config).file(plan.destination)
	await pipeline(
		createReadStream(plan.sourcePath),
		file.createWriteStream({
			resumable: false,
			preconditionOpts: { ifGenerationMatch: 0 },
			metadata: { contentType: plan.contentType, cacheControl: CACHE_CONTROL, metadata: { firebaseStorageDownloadTokens: downloadToken } },
		}),
	)
	const [stored] = await file.getMetadata()
	if (stored.metadata?.firebaseStorageDownloadTokens !== downloadToken) throw new Error('The download token was not stored on the uploaded object.')
	const url = downloadUrl(config, plan.destination, downloadToken)
	// Whole request including the body: videos need far more than the 20 s default (1 s per MB on top of it).
	const timeoutMs = Math.min(20_000 + Math.ceil(plan.sizeBytes / 1048576) * 1000, 10 * 60_000)
	const served = await verifyPublicDownload(url, { contentType: plan.contentType, sizeBytes: plan.sizeBytes, md5: plan.md5 }, fetch, timeoutMs)
	if (!served.ok) throw new RefusalError(refuse('UPLOAD_VERIFICATION_FAILED', { reason: `${plan.destination} was uploaded, but fetching its URL without credentials failed: ${served.problem}. Its URL is not returned.`, howToProceed: 'Do not use it. Tell the user; the file stays in Storage and can only be removed by hand.' }))
	return { url }
}

export const registerSocialTools = (server: McpServer, config: Config): void => {
	server.registerTool(
		TOOL,
		{
			title: 'Upload social media files to Storage',
			description: `Uploads images (.jpg/.jpeg/.png, up to 20 MB) and MP4 videos (up to 300 MB) from the local social folder to Firebase Storage so Metricool can fetch them by URL. Files are read ONLY from <SOCIAL_SOURCE_DIR>/<YYYY-MM>/ (names only: no folders, no paths, no links leaving it) and written ONLY to social/<YYYY-MM>/<same file name>; the name must be lowercase letters, digits, "-", "_" and "." only. Never overwrites: an existing object is refused with ALREADY_EXISTS and its URL is returned. Videos are checked for HDR (BT.2020 / PQ / HLG) by reading the MP4 colr atom: HDR is refused with VIDEO_HDR (Meta rejects it); a missing colr is only a warning. ONE dry run covers the whole batch (up to ${MAX_FILES_PER_BATCH} files): if any file is refused the dry run is refused as a whole, with every file's verdict in details.files, and no token is issued. The real call uploads the files one by one, stops at the first failure and reports what was uploaded. Each URL is verified with an anonymous GET (status, content type, size, md5) before it is returned. Returns the public URL of each file, ready for Metricool. There is no delete tool: the files can be removed by hand once Metricool has copied them.`,
			inputSchema: {
				files: z.array(z.string()).min(1).max(MAX_FILES_PER_BATCH).describe('File NAMES in the month folder of the social source folder, e.g. ["01-post.jpg", "reel-hello.mp4"]. Not paths.'),
				month: z.string().optional().describe('Target month as YYYY-MM; defaults to the current month. Both the source folder and the Storage folder.'),
				dryRun: z.boolean().optional().describe('Report what would be uploaded without uploading anything. Always true when the server runs with DRY_RUN=true.'),
				confirmationToken: CONFIRMATION_TOKEN_FIELD,
			},
			annotations: WRITE,
		},
		runTool(async (args: { files: string[]; month?: string; dryRun?: boolean; confirmationToken?: string }): Promise<ToolResult<unknown>> => {
			const dry = isDryRun(config, args.dryRun)
			const payload = normalizePayload(args)
			const gate = dry ? undefined : verifyConfirmation(TOOL, payload, args.confirmationToken)
			// A month left out resolves to the one decided in the dry run, even if the calendar turned in between.
			const month = args.month ?? (typeof gate?.context.month === 'string' ? gate.context.month : currentMonth())
			const invalid = (reason: string, howToProceed?: string) => new RefusalError(refuse('VALIDATION_FAILED', { reason, ...(howToProceed ? { howToProceed } : {}) }))
			if (!MONTH_PATTERN.test(month)) throw invalid(`"${month}" is not a valid month: use YYYY-MM, e.g. 2026-12.`)
			if (new Set(args.files).size !== args.files.length) throw invalid('The list contains the same file name more than once.')

			const inspected: (Plan | Problem)[] = []
			for (const name of args.files) inspected.push(await inspect(config, month, name))
			const problems = inspected.filter(isProblem)

			if (problems.length > 0) {
				for (const item of inspected) auditFile(config, item.name, month, dry, isProblem(item) ? 'refused' : 'ok', item.destination, isProblem(item) ? item.code : undefined)
				const codes = new Set(problems.map((p) => p.code))
				const code = codes.size === 1 ? [...codes][0] : 'VALIDATION_FAILED'
				const files = inspected.map((item) => (isProblem(item) ? { name: item.name, status: 'refused', code: item.code, reason: item.reason, ...(item.howToProceed ? { howToProceed: item.howToProceed } : {}), ...(item.existingUrl ? { existingUrl: item.existingUrl } : {}), ...(item.colour ? { hdr: hdrView(item) } : {}) } : { status: 'ok', ...describe(item) }))
				throw new RefusalError(
					refuse(code, {
						reason: `${problems.length} of ${inspected.length} files cannot be uploaded, so nothing was (or will be) uploaded from this batch: ${problems.map((p) => `${p.name} (${p.code})`).join(', ')}.`,
						howToProceed: `Show each refused file with its reason, then run a new dry run without those files (or after fixing them). A file refused as ALREADY_EXISTS already has a URL: use it.${problems.some((p) => p.code === 'VIDEO_HDR') ? ` For VIDEO_HDR: ${refuse('VIDEO_HDR').howToProceed}` : ''}`,
						details: { month, files },
					}),
				)
			}

			const plans = inspected as Plan[]
			const warnings = plans.flatMap((p) => p.warnings)
			const totalBytes = plans.reduce((sum, p) => sum + p.sizeBytes, 0)

			if (dry) {
				for (const plan of plans) auditFile(config, plan.name, month, true, 'ok', plan.destination)
				const fingerprints = Object.fromEntries(plans.map((p) => [p.name, { sizeBytes: p.sizeBytes, md5: p.md5 }]))
				const confirmation = issueConfirmation(TOOL, payload, { month, fingerprints }, config.confirmationTtlSeconds)
				return ok(
					{
						dryRun: true,
						month,
						files: plans.map(describe),
						totalBytes,
						sideEffects: [
							`Uploads ${plans.length} file(s), ${(totalBytes / 1048576).toFixed(1)} MB in total, to Storage under social/${month}/ only, one by one; stops at the first failure.`,
							'Each file gets a public URL (public read, immutable Cache-Control, download token). Anyone with the URL can fetch it.',
							'Existing files are never overwritten and nothing is deleted. Cleanup of social/ stays manual, after Metricool has copied the files.',
							'Does not touch Firestore.',
						],
						nextStep: 'Show this recap to the user. After an explicit "sì", repeat the call with the same arguments and the confirmationToken.',
						...confirmation,
					},
					warnings,
				)
			}

			// The files must still be exactly the ones the user approved.
			const approved = (gate?.context.fingerprints ?? {}) as Record<string, { sizeBytes: number; md5: string }>
			const changed = plans.filter((p) => approved[p.name]?.md5 !== p.md5 || approved[p.name]?.sizeBytes !== p.sizeBytes).map((p) => p.name)
			if (changed.length > 0) throw invalid(`These files changed since the dry run the user approved: ${changed.join(', ')}. Nothing was uploaded.`, 'Run a new dry run and show the recap again.')

			if (gate) spendConfirmation(gate.token)
			const outcome = await runBatch(plans, async (plan) => {
				try {
					const { url } = await uploadOne(config, plan)
					auditFile(config, plan.name, month, false, 'ok', plan.destination)
					return { name: plan.name, destination: plan.destination, contentType: plan.contentType, sizeBytes: plan.sizeBytes, url }
				} catch (error) {
					auditFile(config, plan.name, month, false, error instanceof RefusalError ? 'refused' : 'error', plan.destination, error instanceof RefusalError ? error.refusal.code : undefined)
					throw error
				}
			})

			if (outcome.failed) {
				const { item, error } = outcome.failed
				const refusal = error instanceof RefusalError ? error.refusal : undefined
				throw new RefusalError(
					refuse(refusal && refusal.code === 'UPLOAD_VERIFICATION_FAILED' ? 'UPLOAD_VERIFICATION_FAILED' : 'UPLOAD_FAILED', {
						reason: `The batch stopped at ${item.name}: ${refusal ? refusal.reason : error instanceof Error ? error.message : String(error)}. Uploaded before it: ${outcome.uploaded.length}. Not attempted: ${outcome.notAttempted.length}.`,
						howToProceed: 'Tell the user what was uploaded and what was not. To go on, run a new dry run for the files that are missing (the uploaded ones will show as ALREADY_EXISTS).',
						details: { month, uploaded: outcome.uploaded, failed: { name: item.name, destination: item.destination }, notAttempted: outcome.notAttempted.map((p) => p.name) },
					}),
				)
			}

			return ok(
				{
					month,
					uploaded: outcome.uploaded,
					urls: outcome.uploaded.map((u) => u.url),
					nextStep: 'Give these URLs to the Metricool posts. Once Metricool has copied the files they can be deleted from Storage (social/ cleanup is manual).',
				},
				warnings,
			)
		}),
	)
}
