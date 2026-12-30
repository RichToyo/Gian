// Gian 0.7.9 was written in TypeScript. The Go Host has to describe its tools
// and judge answers to approvals the same way, so what the old source says is
// recorded in the two JSON files next to this script. No test runs this script
// or reads git history; it is here to show where the recordings come from.
//
//   node record-079.mjs           compares the recordings with the old source
//   node record-079.mjs --write   writes what the old source says
//
// It needs a clone with the history of main.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const commit = '3ed699fe9b3b00b168e3b163c98f79d9d02788b3'
const write = process.argv.includes('--write')
const file = (name) => join(import.meta.dirname, name)
const old = (path) => execFileSync('git', ['show', `${commit}:${path}`], { cwd: import.meta.dirname, encoding: 'utf8' })

// The tools: name, description, annotations and parameters, in their order.
const dir = mkdtempSync(join(tmpdir(), 'gian-079-'))
let definitions
try {
  const methods = old('packages/shared/src/tool.ts').match(/export const GIAN_TOOL_METHODS\s*=\s*\[[\s\S]*?\]\s*as const;/)[0]
  writeFileSync(join(dir, 'tool.ts'), `${methods}\nexport type GianToolMethod = (typeof GIAN_TOOL_METHODS)[number];\n`)
  writeFileSync(join(dir, 'schemas.ts'), old('packages/tool-mcp/src/schemas.ts').replace('@gian/shared', './tool.ts'))
  definitions = (await import(pathToFileURL(join(dir, 'schemas.ts')))).GIAN_MCP_TOOL_DEFINITIONS
} finally {
  rmSync(dir, { recursive: true })
}
const tools = definitions.map(({ name, description, annotations, inputSchema }) => (
  // The Go Host builds the parameters of gian_call itself, from the caller's rights.
  name === 'gian_call' ? { name, description, annotations } : { name, description, annotations, inputSchema }
))
const hashes = Object.fromEntries(['a&b', 'a\u2028b', 'a\u2029b'].map((title) => (
  [title, createHash('sha256').update('pa.work\0').update(JSON.stringify({ title })).digest('hex')]
)))
const ascii = (value) => JSON.stringify(value).replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)
if (write) {
  writeFileSync(file('tools-079.json'), `{"hashes":${ascii(hashes)},\n"tools":[\n${tools.map(ascii).join(',\n')}\n]}\n`)
}
assert.deepEqual(JSON.parse(readFileSync(file('tools-079.json'), 'utf8')), { hashes, tools })

// The answers: does the old check let this answer through? One case a line.
const service = old('packages/host/src/tool/service.ts')
const source = service.slice(service.indexOf('function inputMap('), service.indexOf('export class GianToolService'))
const check = new Function('fail', `${stripTypeScriptTypes(source).replace(/\bexport\s+function\b/g, 'function')}
return validateInteractionAnswers`)((code, message) => { throw new Error(`${code}: ${message}`) })
const accepts = (entry) => {
  try {
    check({ payload: entry.subject_text === undefined ? entry.subject : JSON.parse(entry.subject_text) }, entry.answers, entry.option)
    return true
  } catch {
    return false
  }
}
let cases = 0
const lines = readFileSync(file('approval-answers-079.json'), 'utf8').split('\n').map((line) => {
  if (!line.startsWith('{"accepted":')) return line
  cases += 1
  const entry = JSON.parse(line.replace(/,$/, ''))
  if (!write) assert.equal(entry.accepted, accepts(entry), entry.name)
  return line.replace(/^\{"accepted":(true|false)/, `{"accepted":${accepts(entry)}`)
})
if (write) writeFileSync(file('approval-answers-079.json'), lines.join('\n'))
console.log(`${tools.length} tools, ${Object.keys(hashes).length} hashes and ${cases} answers are the same as in ${commit.slice(0, 8)}`)
