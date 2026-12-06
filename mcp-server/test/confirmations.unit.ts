// Unit tests for the write-gate tokens (D11) with an injected clock.
import assert from 'node:assert/strict'
import { RefusalError } from '../src/errors.js'
import { clearConfirmationsForTests, issueConfirmation, normalizePayload, spendConfirmation, verifyConfirmation } from '../src/confirmations.js'

const T0 = 1_000_000
const refusalCode = (fn: () => unknown): string | undefined => {
	try {
		fn()
	} catch (error) {
		return error instanceof RefusalError ? error.refusal.code : 'other'
	}
	return undefined
}

clearConfirmationsForTests()
const payload = { title: 'A', categoryIds: ['x', 'y'], nested: { b: 1, a: 2 } }

// issue + verify (key order and control fields do not matter)
const { confirmationToken, confirmationExpiresAt } = issueConfirmation('create_artwork', payload, { storagePath: 'p' }, 900, T0)
assert.equal(confirmationExpiresAt, new Date(T0 + 900_000).toISOString())
const same = normalizePayload({ nested: { a: 2, b: 1 }, categoryIds: ['x', 'y'], title: 'A', dryRun: true, confirmationToken: 'ignored' })
assert.deepEqual(verifyConfirmation('create_artwork', same, confirmationToken, T0 + 1000).context, { storagePath: 'p' })

// missing / unknown / other tool / changed payload / array order
assert.equal(refusalCode(() => verifyConfirmation('create_artwork', payload, undefined, T0)), 'CONFIRMATION_REQUIRED')
assert.equal(refusalCode(() => verifyConfirmation('create_artwork', payload, 'nope', T0)), 'CONFIRMATION_REQUIRED')
assert.equal(refusalCode(() => verifyConfirmation('update_artwork', payload, confirmationToken, T0)), 'CONFIRMATION_REQUIRED')
assert.equal(refusalCode(() => verifyConfirmation('create_artwork', { ...payload, title: 'B' }, confirmationToken, T0)), 'CONFIRMATION_REQUIRED')
assert.equal(refusalCode(() => verifyConfirmation('create_artwork', { ...payload, categoryIds: ['y', 'x'] }, confirmationToken, T0)), 'CONFIRMATION_REQUIRED')

// verifying does not spend; spending does, and a token works once
assert.equal(refusalCode(() => verifyConfirmation('create_artwork', payload, confirmationToken, T0 + 2000)), undefined)
spendConfirmation(confirmationToken)
assert.equal(refusalCode(() => verifyConfirmation('create_artwork', payload, confirmationToken, T0 + 3000)), 'CONFIRMATION_REQUIRED')

// expiry
const second = issueConfirmation('create_artwork', payload, {}, 900, T0)
assert.equal(refusalCode(() => verifyConfirmation('create_artwork', payload, second.confirmationToken, T0 + 899_999)), undefined)
assert.equal(refusalCode(() => verifyConfirmation('create_artwork', payload, second.confirmationToken, T0 + 900_000)), 'CONFIRMATION_REQUIRED')

console.log('confirmations: OK')
