import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import type { Config } from './config.js'

export interface AuditEntry {
	tool: string
	input: unknown
	dryRun: boolean
	documentIds?: string[]
	storagePaths?: string[]
	result: 'ok' | 'refused' | 'error'
	code?: string
}

// Keys whose values must never reach the log, at any depth.
const SECRET_KEY = /(private[_-]?key|secret|token|password|credential|authorization|api[_-]?key)/i

const redact = (value: unknown, depth = 0): unknown => {
	if (depth > 8) return '[truncated]'
	if (Array.isArray(value)) return value.map((item) => redact(item, depth + 1))
	if (value && typeof value === 'object') {
		return Object.fromEntries(
			Object.entries(value).map(([key, inner]) => [key, SECRET_KEY.test(key) ? '[redacted]' : redact(inner, depth + 1)]),
		)
	}
	return value
}

// Appends one JSON line per write (dry runs included, flagged). A logging failure never fails the tool:
// it is reported on stderr, which MCP clients keep out of the protocol stream.
export const appendAudit = (config: Config, entry: AuditEntry): void => {
	try {
		mkdirSync(dirname(config.auditLogPath), { recursive: true })
		const line = JSON.stringify({ timestamp: new Date().toISOString(), ...entry, input: redact(entry.input) })
		appendFileSync(config.auditLogPath, `${line}\n`, { mode: 0o600 })
	} catch (error) {
		console.error('[audit] could not write the audit log:', error)
	}
}
