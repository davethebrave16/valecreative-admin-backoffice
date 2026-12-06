// Builds the Claude Desktop extensions (.mcpb), one per platform: node build-mcpb.mjs [darwin-arm64 | win32-x64 ...]
//
// The server bundle (dist/index.js, from `npm run build`) is platform independent; what differs is sharp's native
// binaries. Each target is staged in dist-mcpb/stage-<target>/ with `npm install --os=… --cpu=…`, so only that
// platform's @img/sharp-* packages are installed, then packed with the official `mcpb pack`.
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'

const TARGETS = {
	'darwin-arm64': { os: 'darwin', cpu: 'arm64', sharp: ['@img/sharp-darwin-arm64', '@img/sharp-libvips-darwin-arm64'] },
	'win32-x64': { os: 'win32', cpu: 'x64', sharp: ['@img/sharp-win32-x64'] },
}

const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
const requested = process.argv.slice(2)
const names = requested.length > 0 ? requested : Object.keys(TARGETS)
for (const name of names) if (!TARGETS[name]) throw new Error(`Unknown target "${name}" (known: ${Object.keys(TARGETS).join(', ')})`)
if (!existsSync('dist/index.js')) throw new Error('dist/index.js is missing: run `npm run build` first (npm run build:mcpb does)')

const run = (command, args, cwd) => execFileSync(command, args, { cwd, stdio: ['ignore', 'inherit', 'inherit'] })
const folderSize = (path) =>
	readdirSync(path, { withFileTypes: true }).reduce((sum, entry) => sum + (entry.isDirectory() ? folderSize(`${path}/${entry.name}`) : statSync(`${path}/${entry.name}`).size), 0)

mkdirSync('dist-mcpb', { recursive: true })
const template = readFileSync('mcpb/manifest.template.json', 'utf8')

for (const name of names) {
	const target = TARGETS[name]
	const stage = `dist-mcpb/stage-${name}`
	const output = `dist-mcpb/valecreative-assistant-${pkg.version}-${name}.mcpb`
	console.log(`\n== ${name} ==`)
	rmSync(stage, { recursive: true, force: true })
	rmSync(output, { force: true })
	mkdirSync(`${stage}/server`, { recursive: true })

	cpSync('dist/index.js', `${stage}/server/index.js`)
	writeFileSync(`${stage}/manifest.json`, template.replaceAll('__VERSION__', pkg.version).replaceAll('__PLATFORM__', target.os))
	// Only the runtime dependencies, same versions as this package (and its lockfile).
	writeFileSync(
		`${stage}/package.json`,
		JSON.stringify({ name: 'valecreative-assistant-extension', version: pkg.version, private: true, type: 'module', dependencies: pkg.dependencies }, null, '\t'),
	)
	cpSync('package-lock.json', `${stage}/package-lock.json`)
	run('npm', ['install', '--omit=dev', '--no-audit', '--no-fund', '--ignore-scripts', `--os=${target.os}`, `--cpu=${target.cpu}`], stage)
	rmSync(`${stage}/package-lock.json`)

	// The right native binaries must be there, and no other platform's.
	for (const dir of target.sharp) if (!existsSync(`${stage}/node_modules/${dir}`)) throw new Error(`${dir} was not installed in ${stage}`)
	const foreign = existsSync(`${stage}/node_modules/@img`) ? readdirSync(`${stage}/node_modules/@img`).filter((d) => d.startsWith('sharp') && !target.sharp.includes(`@img/${d}`) && !['sharp-wasm32'].includes(d)) : []
	if (foreign.length > 0) throw new Error(`Other platforms' sharp binaries in ${stage}: ${foreign.join(', ')}`)

	run('npx', ['mcpb', 'validate', `${stage}/manifest.json`])
	run('npx', ['mcpb', 'pack', stage, output])
	console.log(`${output}  (${(statSync(output).size / 1048576).toFixed(1)} MB packed, ${(folderSize(stage) / 1048576).toFixed(0)} MB unpacked)`)
}
