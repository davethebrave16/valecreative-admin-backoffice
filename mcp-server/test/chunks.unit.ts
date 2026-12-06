import assert from 'node:assert/strict'
import { BATCH_LIMIT, chunkOps } from '../src/writes.js'

assert.equal(BATCH_LIMIT, 500)
const sizes = (n: number) => chunkOps(Array.from({ length: n }, (_, i) => i)).map((c) => c.length)
assert.deepEqual(sizes(0), [])
assert.deepEqual(sizes(1), [1])
assert.deepEqual(sizes(500), [500])
assert.deepEqual(sizes(501), [500, 1])
assert.deepEqual(sizes(1000), [500, 500])
assert.deepEqual(sizes(1203), [500, 500, 203])
assert.deepEqual(chunkOps([1, 2, 3], 2), [[1, 2], [3]])
console.log('chunking: OK')
