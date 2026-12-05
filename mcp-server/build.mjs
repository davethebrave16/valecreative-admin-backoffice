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
