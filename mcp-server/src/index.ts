import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { ConfigError, loadConfig, type Config } from './config.js'
import { checkDriveFolder } from './drive.js'
import { getBucket, getDb } from './firebase.js'
import { registerArtworkReadTools } from './tools/artworks.js'
import { registerArtworkWriteTools } from './tools/artworkWrites.js'
import { registerImageTools } from './tools/images.js'
import { registerDriveTools } from './tools/drive.js'
import { registerSeriesReadTools } from './tools/series.js'
import { registerSeriesWriteTools } from './tools/seriesWrites.js'
import { registerSocialTools } from './tools/social.js'
import { registerTaxonomyTools } from './tools/taxonomies.js'

const SERVER_NAME = 'valecreative-assistant'
const SERVER_VERSION = '0.3.0'

// stdout is the MCP protocol channel: every diagnostic goes to stderr. The exit waits for the stderr write to be
// flushed (a pipe can lose it on an immediate process.exit), so a startup failure is always visible to the client.
const fail = (message: string): never => {
	process.exitCode = 1
	process.stderr.write(`${message}\n`, () => process.exit(1))
	// Safety net in case the write callback never fires.
	setTimeout(() => process.exit(1), 2000).unref()
	return undefined as never
}

const describeError = (error: unknown): string => (error instanceof Error ? (error.stack ?? error.message) : String(error))
process.on('uncaughtException', (error) => fail(`Fatal (uncaught exception): ${describeError(error)}`))
process.on('unhandledRejection', (reason) => fail(`Fatal (unhandled rejection): ${describeError(reason)}`))

// `node dist/index.js --check`: verifies config, Firestore, Storage and Drive access, then exits.
const runCheck = async (config: Config): Promise<void> => {
	console.error(`Project ${config.projectId} · bucket ${config.storageBucket} · dry run: ${config.dryRun}`)
	console.error(config.usesEmulator ? 'Using the Firebase emulators.' : `Credentials: ${config.credentialsPath}`)

	await getDb(config).collection('artworks').limit(1).get()
	console.error('Firestore: OK')

	// Listing needs only storage.objects.list (objectViewer); bucket.exists() would need storage.buckets.get,
	// which the least-privilege roles deliberately do not grant.
	await getBucket(config).getFiles({ maxResults: 1, autoPaginate: false })
	console.error('Storage: OK')

	if (config.usesEmulator) console.error('Drive: skipped (emulator mode)')
	else console.error(`Drive: OK (folder "${await checkDriveFolder(config)}")`)
}

const main = async (): Promise<void> => {
	const config = loadConfig()

	if (process.argv.includes('--check')) {
		await runCheck(config)
		return
	}

	const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION })

	// Phase 3: read tools. Phase 4: artwork write tools. Phase 5: series write tools. Then: social media uploads.
	registerTaxonomyTools(server, config)
	registerArtworkReadTools(server, config)
	registerSeriesReadTools(server, config)
	registerDriveTools(server, config)
	registerArtworkWriteTools(server, config)
	registerImageTools(server, config)
	registerSeriesWriteTools(server, config)
	registerSocialTools(server, config)
	// D6/D8/D10: no publish tool, no delete tool, no generic "write document" tool.

	await server.connect(new StdioServerTransport())
	console.error(`${SERVER_NAME} ${SERVER_VERSION} ready (project ${config.projectId}, dry run: ${config.dryRun})`)
}

main().catch((error: unknown) => {
	if (error instanceof ConfigError) fail(error.message)
	else fail(`Fatal: ${error instanceof Error ? error.message : String(error)}`)
})
