// Unit tests for how config.ts treats settings handed over by a desktop extension (.mcpb manifest env).
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ConfigError, loadConfig } from '../src/config.js'

// Bundled into dist-test/cfg/ so the package root has no .env of its own (a dev checkout's real .env would fill values in).
const dir = mkdtempSync(join(tmpdir(), 'vc-config-'))
// An empty home too: ~/.config/valecreative/assistant.env on a developer machine must not fill values in.
process.env.HOME = dir
process.env.USERPROFILE = dir
const keyPath = join(dir, 'key.json')
writeFileSync(keyPath, JSON.stringify({ type: 'service_account', client_email: 'a@b.iam.gserviceaccount.com' }))
const noFile = join(dir, 'none.env')

const base = {
	VALECREATIVE_ENV_FILE: noFile,
	FIREBASE_PROJECT_ID: 'p',
	FIREBASE_STORAGE_BUCKET: 'p.firebasestorage.app',
	DRIVE_FOLDER_ID: 'folder',
	BACKOFFICE_BASE_URL: 'https://admin.example.com/',
	GOOGLE_APPLICATION_CREDENTIALS: keyPath,
	ASSISTANT_ADMIN_ID: 'claude-assistant:david',
	DRY_RUN: 'true',
}
const withEnv = <T>(env: Record<string, string>, fn: () => T): T => {
	const saved = { ...process.env }
	for (const key of Object.keys(process.env)) if (/^(FIREBASE_|DRIVE_|SITE_|SOCIAL_|BACKOFFICE_|GOOGLE_|ASSISTANT_|DRY_RUN|FIRESTORE_|VALECREATIVE_|AUDIT_|CONFIRMATION_)/.test(key)) delete process.env[key]
	Object.assign(process.env, env)
	try {
		return fn()
	} finally {
		for (const key of Object.keys(process.env)) delete process.env[key]
		Object.assign(process.env, saved)
	}
}
const problems = (env: Record<string, string>): string[] =>
	withEnv(env, () => {
		try {
			loadConfig()
		} catch (error) {
			if (error instanceof ConfigError) return error.problems
			throw error
		}
		return []
	})

// complete manifest-style environment loads
const ok = withEnv(base, () => loadConfig())
assert.equal(ok.assistantAdminId, 'claude-assistant:david')
assert.equal(ok.credentialsPath, keyPath)
assert.equal(ok.dryRun, true)

// a key path given with ~ (as typed in a settings form) is expanded to the home folder
assert.equal(withEnv({ ...base, GOOGLE_APPLICATION_CREDENTIALS: '~/key.json' }, () => loadConfig()).credentialsPath, keyPath)

// optional site URL left empty, or left as the literal placeholder, falls back to the default
for (const blank of ['', '   ', '${user_config.site_url}']) {
	assert.equal(withEnv({ ...base, SITE_BASE_URL: blank }, () => loadConfig()).siteBaseUrl, 'https://valentinadamiano.it', `site url ${JSON.stringify(blank)}`)
}
// social source folder: default under the home folder, ~ expanded, empty / placeholder fall back to the default
const socialDefault = join(dir, 'Workspace', 'valecreative', 'social')
assert.equal(ok.socialSourceDir, socialDefault)
for (const blank of ['', '${user_config.social_source_dir}']) assert.equal(withEnv({ ...base, SOCIAL_SOURCE_DIR: blank }, () => loadConfig()).socialSourceDir, socialDefault, `social dir ${JSON.stringify(blank)}`)
assert.equal(withEnv({ ...base, SOCIAL_SOURCE_DIR: '~/posts' }, () => loadConfig()).socialSourceDir, join(dir, 'posts'))
assert.equal(withEnv({ ...base, SOCIAL_SOURCE_DIR: '/somewhere/social' }, () => loadConfig()).socialSourceDir, '/somewhere/social')

// a real value is still validated
assert.ok(problems({ ...base, SITE_BASE_URL: 'not a url' }).some((p) => p.startsWith('SITE_BASE_URL')))

// a required value left empty / unreplaced is reported as missing, not silently accepted
for (const key of ['FIREBASE_PROJECT_ID', 'FIREBASE_STORAGE_BUCKET', 'DRIVE_FOLDER_ID', 'BACKOFFICE_BASE_URL']) {
	for (const blank of ['', '${user_config.x}']) assert.ok(problems({ ...base, [key]: blank }).includes(`${key} is missing`), `${key} ${JSON.stringify(blank)}`)
}
assert.ok(problems({ ...base, GOOGLE_APPLICATION_CREDENTIALS: '' }).some((p) => p.startsWith('GOOGLE_APPLICATION_CREDENTIALS is missing')))

// same refusals as with .env: missing key file, not a service account, not JSON, the CI production key
assert.ok(problems({ ...base, GOOGLE_APPLICATION_CREDENTIALS: join(dir, 'nope.json') }).some((p) => p.includes('does not exist')))
const notKey = join(dir, 'other.json')
writeFileSync(notKey, JSON.stringify({ type: 'authorized_user' }))
assert.ok(problems({ ...base, GOOGLE_APPLICATION_CREDENTIALS: notKey }).some((p) => p.includes('not a service account key')))
const garbage = join(dir, 'garbage.json')
writeFileSync(garbage, 'nope')
assert.ok(problems({ ...base, GOOGLE_APPLICATION_CREDENTIALS: garbage }).some((p) => p.includes('not valid JSON')))
const ciKey = join(dir, 'google-sa-key-prod.json')
writeFileSync(ciKey, JSON.stringify({ type: 'service_account', client_email: 'a@b.c' }))
assert.ok(problems({ ...base, GOOGLE_APPLICATION_CREDENTIALS: ciKey }).some((p) => p.includes('dedicated service account')))
// a key inside the extension folder / repository is refused
assert.ok(problems({ ...base, GOOGLE_APPLICATION_CREDENTIALS: new URL('../../package.json', import.meta.url).pathname }).some((p) => p.includes('outside the repository')))

console.log('config.unit: all checks passed')
