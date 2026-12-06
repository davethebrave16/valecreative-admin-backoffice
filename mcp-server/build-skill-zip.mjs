// Builds the skill ZIP for claude.ai (Customize > Skills > Upload) from plugin/skills/valecreative-assistant, the same
// source the Claude Code plugin uses. The ZIP's top level is the skill folder, whose name must equal `name:` in SKILL.md.
import { zipSync } from 'fflate'
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join, posix } from 'node:path'

const SKILL_DIR = '../plugin/skills/valecreative-assistant'
const FOLDER = 'valecreative-assistant'
const OUTPUT = `dist-skill/${FOLDER}.zip`

const skill = readFileSync(join(SKILL_DIR, 'SKILL.md'), 'utf8')
const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(skill)?.[1]
if (!front) throw new Error('SKILL.md has no front matter')
const field = (key) => new RegExp(`^${key}:\\s*(.+)$`, 'm').exec(front)?.[1].trim()
const name = field('name')
const description = field('description')
if (name !== FOLDER) throw new Error(`SKILL.md name "${name}" must equal the folder name "${FOLDER}"`)
if (!description) throw new Error('SKILL.md has no description')
if (description.length > 1024) throw new Error(`description is ${description.length} characters (claude.ai allows 1024)`)
for (const file of ['SKILL.md', ...readdirSync(join(SKILL_DIR, 'references')).map((f) => `references/${f}`)]) {
	if (/\bDavid\b/.test(readFileSync(join(SKILL_DIR, file), 'utf8'))) throw new Error(`the skill must stay person-neutral: found "David" in ${file}`)
}

const files = {}
const add = (dir, prefix) => {
	for (const entry of readdirSync(dir).sort()) {
		const path = join(dir, entry)
		if (entry.startsWith('.')) continue
		if (statSync(path).isDirectory()) add(path, posix.join(prefix, entry))
		else files[posix.join(prefix, entry)] = new Uint8Array(readFileSync(path))
	}
}
add(SKILL_DIR, FOLDER)

mkdirSync('dist-skill', { recursive: true })
// Fixed modification time: the same sources always give the same bytes.
writeFileSync(OUTPUT, zipSync(files, { level: 9, mtime: new Date('2026-01-01T00:00:00Z') }))
console.log(`${OUTPUT} (${statSync(OUTPUT).size} bytes): ${Object.keys(files).join(', ')}`)
