// The plugin ships its own dependency manifest (an installed plugin is copied, and nothing outside it comes along).
// It must list exactly the server's runtime dependencies, with the same versions.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = (path: string) => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8')) as { dependencies: Record<string, string> }
assert.deepEqual(read('../../plugin/package.json').dependencies, read('../package.json').dependencies)
console.log('plugin dependencies parity: OK')
