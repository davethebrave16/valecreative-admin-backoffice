// Bundles OUR code only: the server sources plus the backoffice files reached through the
// @backoffice/* aliases (their extensionless relative imports, e.g. './slugify', are rejected by
// Node's ESM loader, so they must be bundled). tsc only type-checks (`npm run typecheck`).
//
// Every npm dependency stays external (resolved from node_modules at runtime), never bundled:
// sharp is a native addon, and firebase-admin / googleapis / grpc load .proto files and other
// assets from disk relative to their own package folder, which breaks once inlined.
// `packages: 'external'` marks every bare import as external, so new dependencies are covered
// automatically; the aliases are resolved first, so @backoffice/* files are still bundled.
import { build } from 'esbuild'
import { cpSync, mkdirSync } from 'node:fs'

await build({
	entryPoints: { index: 'src/index.ts', reconcile: 'src/reconcile.ts' },
	outdir: 'dist',
	bundle: true,
	platform: 'node',
	format: 'esm',
	target: 'node22',
	sourcemap: true,
	packages: 'external',
	alias: {
		'@backoffice/utils': '../src/utils',
		'@backoffice/types': '../src/types/index.ts',
	},
	banner: { js: '#!/usr/bin/env node' },
})

// The plugin must be self-contained (an installed plugin is copied to a cache and nothing outside its folder is
// copied), so the same bundle is published into ../plugin/server. Its npm dependencies are declared in
// ../plugin/package.json (kept equal to this package's by test/plugin-deps.parity.ts).
mkdirSync('../plugin/server', { recursive: true })
for (const file of ['index.js', 'index.js.map', 'reconcile.js', 'reconcile.js.map']) cpSync(`dist/${file}`, `../plugin/server/${file}`)
