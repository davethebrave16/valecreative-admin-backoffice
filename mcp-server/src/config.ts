import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'

// mcp-server/ — src/ and dist/ are both one level below it
const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const REPO_ROOT = resolve(PACKAGE_ROOT, '..')
const expandHome = (path: string): string => path.replace(/^~(?=$|[\\/])/, homedir())

// Where the personal settings live, in this order (the first file that sets a variable wins, and variables
// already set by the MCP client always win over files):
//   1. VALECREATIVE_ENV_FILE (explicit path)
//   2. <package root>/.env      (development inside mcp-server/)
//   3. ~/.config/valecreative/assistant.env   (default when installed as a plugin; same folder as the key)
const ENV_FILES = (): string[] =>
	[process.env.VALECREATIVE_ENV_FILE ? resolve(expandHome(process.env.VALECREATIVE_ENV_FILE)) : undefined, resolve(PACKAGE_ROOT, '.env'), resolve(homedir(), '.config', 'valecreative', 'assistant.env')].filter(
		(path): path is string => path !== undefined,
	)

// Safe by default: writes stay dry runs until DRY_RUN=false is set explicitly.
const booleanString = z
	.enum(['true', 'false'])
	.default('true')
	.transform((value) => value === 'true')

const url = z.string().url().transform((value) => value.replace(/\/+$/, ''))

const schema = z.object({
	FIREBASE_PROJECT_ID: z.string().min(1),
	FIREBASE_STORAGE_BUCKET: z.string().min(1),
	DRIVE_FOLDER_ID: z.string().min(1),
	BACKOFFICE_BASE_URL: url,
	SITE_BASE_URL: url.default('https://valentinadamiano.it'),
	AUDIT_LOG_PATH: z.string().min(1).default('~/.config/valecreative/audit-log.jsonl'),
	DRIVE_IMPORTS_PATH: z.string().min(1).default('~/.config/valecreative/drive-imports.jsonl'),
	SOCIAL_SOURCE_DIR: z.string().min(1).default('~/Workspace/valecreative/social'),
	ASSISTANT_ADMIN_ID: z.string().min(1).default('claude-assistant'),
	DRY_RUN: booleanString,
	CONFIRMATION_TTL_SECONDS: z.coerce.number().int().min(1).max(86400).default(900),
	GOOGLE_APPLICATION_CREDENTIALS: z.string().optional(),
	FIRESTORE_EMULATOR_HOST: z.string().optional(),
	FIREBASE_STORAGE_EMULATOR_HOST: z.string().optional(),
})

export interface Config {
	projectId: string
	storageBucket: string
	driveFolderId: string
	backofficeBaseUrl: string
	siteBaseUrl: string
	auditLogPath: string
	/** Persistent Drive file → artwork mapping (outside the repo). */
	driveImportsPath: string
	/** Local folder with the social media files; upload_social_assets reads <dir>/<YYYY-MM>/ only. */
	socialSourceDir: string
	assistantAdminId: string
	dryRun: boolean
	/** Validity of a write confirmationToken (D11). */
	confirmationTtlSeconds: number
	credentialsPath: string | undefined
	usesEmulator: boolean
}

export class ConfigError extends Error {
	readonly problems: string[]

	constructor(problems: string[]) {
		super(`Invalid configuration:\n${problems.map((p) => `  - ${p}`).join('\n')}`)
		this.problems = problems
		this.name = 'ConfigError'
	}
}

const isInside = (parent: string, child: string): boolean => {
	const rel = relative(parent, child)
	return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

// A desktop extension (.mcpb) passes its settings as environment variables built from manifest.json. An
// optional setting the user left empty arrives as '' or, on some clients, as the literal '${user_config.x}'.
// Neither is a value: dropping them lets the file lookup and the schema defaults apply, exactly as if the
// variable was never set. Every real value still goes through the same validation below.
const MANIFEST_PLACEHOLDER = /\$\{[^}]*\}/
const dropUnsetClientValues = (): void => {
	for (const key of Object.keys(schema.shape)) {
		const value = process.env[key]
		if (value !== undefined && (value.trim() === '' || MANIFEST_PLACEHOLDER.test(value))) delete process.env[key]
	}
}

// Loads mcp-server/.env (if present) without overriding variables already set by the MCP client.
const loadEnvFiles = (): void => {
	for (const envPath of ENV_FILES()) {
		if (!existsSync(envPath)) continue
		const original = { ...process.env }
		process.loadEnvFile(envPath)
		// process.loadEnvFile never overrides existing variables, so this is only a safety net.
		for (const [key, value] of Object.entries(original)) if (value !== undefined) process.env[key] = value
	}
}

export const loadConfig = (): Config => {
	dropUnsetClientValues()
	loadEnvFiles()
	const parsed = schema.safeParse(process.env)
	const problems: string[] = []

	if (!parsed.success) {
		for (const issue of parsed.error.issues) {
			const key = issue.path.join('.')
			problems.push(issue.code === 'invalid_type' && issue.input === undefined ? `${key} is missing` : `${key}: ${issue.message}`)
		}
	}

	const env = parsed.success ? parsed.data : undefined
	const usesEmulator = Boolean(process.env.FIRESTORE_EMULATOR_HOST)

	// Emulators must be all-or-nothing: Firestore on the emulator with Storage on production (or the
	// reverse) would write real files for fake records.
	if (Boolean(process.env.FIRESTORE_EMULATOR_HOST) !== Boolean(process.env.FIREBASE_STORAGE_EMULATOR_HOST)) {
		problems.push('FIRESTORE_EMULATOR_HOST and FIREBASE_STORAGE_EMULATOR_HOST must be set together (or neither)')
	}

	// Credentials: required against real Firebase, optional with the emulators.
	// `~` is expanded like in the other paths: a settings form or .env value such as ~/.config/... has no shell to do it.
	const credentialsPath = process.env.GOOGLE_APPLICATION_CREDENTIALS
		? resolve(expandHome(process.env.GOOGLE_APPLICATION_CREDENTIALS))
		: undefined
	if (!usesEmulator) {
		if (!credentialsPath) {
			problems.push('GOOGLE_APPLICATION_CREDENTIALS is missing (path to the assistant’s service account key, outside the repo)')
		} else if (!existsSync(credentialsPath)) {
			problems.push(`GOOGLE_APPLICATION_CREDENTIALS points to a file that does not exist: ${credentialsPath}`)
		} else {
			if (isInside(REPO_ROOT, credentialsPath) || isInside(PACKAGE_ROOT, credentialsPath)) {
				problems.push('GOOGLE_APPLICATION_CREDENTIALS must be outside the repository (a key inside the repo risks being committed)')
			}
			if (/google-sa-key-prod\.json$/.test(credentialsPath)) {
				problems.push('GOOGLE_APPLICATION_CREDENTIALS is the scripts/CI production key: the assistant must use its own dedicated service account')
			}
			try {
				const key = JSON.parse(readFileSync(credentialsPath, 'utf8')) as { type?: string; client_email?: string }
				if (key.type !== 'service_account' || !key.client_email) {
					problems.push('GOOGLE_APPLICATION_CREDENTIALS is not a service account key file')
				}
			} catch {
				problems.push('GOOGLE_APPLICATION_CREDENTIALS is not valid JSON')
			}
		}
	}

	// The mapping is personal state that must survive a re-clone and never be committed.
	if (env) {
		const importsPath = resolve(expandHome(env.DRIVE_IMPORTS_PATH))
		if (isInside(REPO_ROOT, importsPath)) problems.push('DRIVE_IMPORTS_PATH must be outside the repository')
	}

	if (problems.length > 0 || !env) throw new ConfigError(problems)

	return {
		projectId: env.FIREBASE_PROJECT_ID,
		storageBucket: env.FIREBASE_STORAGE_BUCKET,
		driveFolderId: env.DRIVE_FOLDER_ID,
		backofficeBaseUrl: env.BACKOFFICE_BASE_URL,
		siteBaseUrl: env.SITE_BASE_URL,
		auditLogPath: resolve(PACKAGE_ROOT, expandHome(env.AUDIT_LOG_PATH)),
		driveImportsPath: resolve(expandHome(env.DRIVE_IMPORTS_PATH)),
		socialSourceDir: resolve(expandHome(env.SOCIAL_SOURCE_DIR)),
		assistantAdminId: env.ASSISTANT_ADMIN_ID,
		dryRun: env.DRY_RUN,
		confirmationTtlSeconds: env.CONFIRMATION_TTL_SECONDS,
		credentialsPath,
		usesEmulator,
	}
}

// Dry run is on when the server is started with DRY_RUN=true or when the single call asks for it.
export const isDryRun = (config: Config, perCall?: boolean): boolean => config.dryRun || perCall === true
