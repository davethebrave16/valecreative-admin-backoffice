import { createHash, randomBytes } from 'node:crypto'
import { RefusalError, refuse } from './errors.js'

// Write gate (decision D11). Reads are autonomous; every write needs David's explicit approval of an exact
// recap. The server enforces it: a write tool only writes when it receives a `confirmationToken` that was
// issued by a DRY RUN of the IDENTICAL arguments. Tokens live in memory only (a restart invalidates them),
// expire after CONFIRMATION_TTL_SECONDS (default 15 min) and work once.

interface Confirmation {
	tool: string
	hash: string
	expiresAt: number
	/** Values decided during the dry run that the real call must reuse (e.g. the exact Storage path shown in the recap). */
	context: Record<string, unknown>
}

const store = new Map<string, Confirmation>()

// Deterministic JSON: sorted keys, undefined dropped, so the same arguments always hash the same.
const canonical = (value: unknown): string => {
	if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
	if (value && typeof value === 'object') {
		const entries = Object.entries(value as Record<string, unknown>)
			.filter(([, v]) => v !== undefined)
			.sort(([a], [b]) => a.localeCompare(b))
		return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`
	}
	return JSON.stringify(value) ?? 'null'
}

// The payload that is approved: every argument except the two control fields.
export const normalizePayload = (args: object): Record<string, unknown> => {
	const { dryRun: _dryRun, confirmationToken: _confirmationToken, ...payload } = args as Record<string, unknown>
	return payload
}

const hashOf = (tool: string, payload: Record<string, unknown>): string =>
	createHash('sha256').update(`${tool}\n${canonical(payload)}`).digest('hex')

const prune = (now: number): void => {
	for (const [token, c] of store) if (c.expiresAt <= now) store.delete(token)
}

export const issueConfirmation = (
	tool: string,
	payload: Record<string, unknown>,
	context: Record<string, unknown>,
	ttlSeconds: number,
	now: number = Date.now(),
): { confirmationToken: string; confirmationExpiresAt: string } => {
	prune(now)
	const confirmationToken = randomBytes(16).toString('base64url')
	const expiresAt = now + ttlSeconds * 1000
	store.set(confirmationToken, { tool, hash: hashOf(tool, payload), expiresAt, context })
	return { confirmationToken, confirmationExpiresAt: new Date(expiresAt).toISOString() }
}

const required = (reason: string) =>
	new RefusalError(
		refuse('CONFIRMATION_REQUIRED', {
			reason,
			howToProceed:
				'Run this tool with the same arguments and dryRun: true, show David the exact recap, and only after his explicit OK repeat the call with the confirmationToken from that dry run.',
		}),
	)

// Checks the token WITHOUT spending it (so a transient failure before the write does not burn it).
export const verifyConfirmation = (
	tool: string,
	payload: Record<string, unknown>,
	token: string | undefined,
	now: number = Date.now(),
): { token: string; context: Record<string, unknown> } => {
	if (!token) throw required('This write has not been approved: no confirmationToken was given. Every write must first be shown to David as a dry-run recap.')
	const found = store.get(token)
	if (!found) throw required('The confirmationToken is unknown, already used, or the server was restarted since the dry run.')
	if (found.expiresAt <= now) {
		store.delete(token)
		throw required('The confirmationToken has expired. Approvals are valid for a short time only.')
	}
	if (found.tool !== tool || found.hash !== hashOf(tool, payload)) {
		throw required('The arguments differ from the dry run David approved (the token only covers the identical call).')
	}
	return { token, context: found.context }
}

// Spends the token: call immediately before the write. A token works once.
export const spendConfirmation = (token: string): void => {
	store.delete(token)
}

export const clearConfirmationsForTests = (): void => store.clear()
