// storageUtils.ts imports the client SDK, so the server keeps its own copy of the upload Cache-Control.
// This fails if the two diverge.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { CACHE_CONTROL } from '../src/tools/images.js'

const source = readFileSync(new URL('../../src/utils/storageUtils.ts', import.meta.url), 'utf8')
const match = /IMAGE_UPLOAD_METADATA\s*=\s*\{\s*cacheControl:\s*'([^']+)'/.exec(source)
assert.ok(match, 'IMAGE_UPLOAD_METADATA not found in src/utils/storageUtils.ts')
assert.equal(CACHE_CONTROL, match[1])
console.log('image metadata parity: OK')
