import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { ConfigError, loadConfig, type Config } from './config.js'
import { checkDriveFolder } from './drive.js'
import { getBucket, getDb } from './firebase.js'

const SERVER_NAME = 'valecreative-assistant'
const SERVER_VERSION = '0.1.0'

// stdout is the MCP protocol channel: every diagnostic goes to stderr.
const fail = (message: string): never => {
	console.error(message)
	process.exit(1)
}

// `node dist/index.js --check`: verifies config, Firestore, Storage and Drive access, then exits.
const runCheck = async (config: Config): Promise<void> => {
	console.error(`Project ${config.projectId} · bucket ${config.storageBucket} · dry run: ${config.dryRun}`)
	console.error(config.usesEmulator ? 'Using the Firebase emulators.' : `Credentials: ${config.credentialsPath}`)

	await getDb(config).collection('artworks').limit(1).get()
	console.error('Firestore: OK')

	const [exists] = await getBucket(config).exists()
	if (!exists) throw new Error(`Storage bucket ${config.storageBucket} not found or not accessible`)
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

	// Tools are registered here from Phase 3 on (tools/taxonomies.ts, drive.ts, artworks.ts, images.ts, series.ts).
	// D6/D8/D10: no publish tool, no delete tool, no generic "write document" tool.

	await server.connect(new StdioServerTransport())
	console.error(`${SERVER_NAME} ${SERVER_VERSION} ready (project ${config.projectId}, dry run: ${config.dryRun})`)
}

main().catch((error: unknown) => {
	if (error instanceof ConfigError) fail(error.message)
	fail(`Fatal: ${error instanceof Error ? error.message : String(error)}`)
})
