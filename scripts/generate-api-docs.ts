/**
 * Generate docs/api-reference.md (and the MCP tools table in docs/mcp.md) from
 * the typed operation registry and Zod request schemas.
 *
 *   bun run docs:api           write the files
 *   bun run docs:api --check   exit 1 when a generated file is stale
 *
 * Never touches the real instance database: the MCP tool metadata import runs
 * against an in-memory libsql URL and a temp known_hosts path.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'

process.env.DATABASE_URL = 'file::memory:'
process.env.LAZYBACKUP_KNOWN_HOSTS = path.join(
  os.tmpdir(),
  `lazybackup-docs-known-hosts-${process.pid}`
)

const CHECK = process.argv.includes('--check')
const ROOT = path.resolve(import.meta.dir, '..')
const API_DOC_PATH = path.join(ROOT, 'docs', 'api-reference.md')
const MCP_DOC_PATH = path.join(ROOT, 'docs', 'mcp.md')
const SYNC_HINT = 'Run `bun run docs:api` and see `.claude/skills/api-sync/SKILL.md`.'

const { buildOpenApiDocument } = await import('../src/lib/api/openapi/build')
const {
  MCP_TOOLS_END,
  MCP_TOOLS_START,
  renderApiReference,
  renderMcpToolsTable,
} = await import('../src/lib/api/openapi/markdown')
const { collectMcpTools } = await import('../src/lib/api/openapi/mcp-tools')

const document = buildOpenApiDocument()
const apiReference = renderApiReference(document)
const mcpTable = renderMcpToolsTable(collectMcpTools())

const stale: string[] = []

if (!existsSync(API_DOC_PATH) || readFileSync(API_DOC_PATH, 'utf8') !== apiReference) {
  if (CHECK) stale.push('docs/api-reference.md')
  else writeFileSync(API_DOC_PATH, apiReference)
}

if (existsSync(MCP_DOC_PATH)) {
  const current = readFileSync(MCP_DOC_PATH, 'utf8')
  const start = current.indexOf(MCP_TOOLS_START)
  const end = start >= 0 ? current.indexOf(MCP_TOOLS_END, start) : -1
  if (start < 0 || end < 0) {
    console.log(
      'docs/mcp.md has no <!-- mcp-tools:start -->/<!-- mcp-tools:end --> markers; skipped the MCP tools table.'
    )
  } else {
    const updated =
      current.slice(0, start + MCP_TOOLS_START.length) +
      '\n' +
      mcpTable +
      current.slice(end)
    if (updated !== current) {
      if (CHECK) stale.push('docs/mcp.md (mcp-tools block)')
      else writeFileSync(MCP_DOC_PATH, updated)
    }
  }
} else {
  console.log('docs/mcp.md not found; skipped the MCP tools table.')
}

if (CHECK) {
  if (stale.length > 0) {
    console.error(`Generated API docs are stale: ${stale.join(', ')}. ${SYNC_HINT}`)
    process.exit(1)
  }
  console.log('Generated API docs are up to date.')
} else {
  console.log(`Wrote docs/api-reference.md (${document.paths ? Object.keys(document.paths).length : 0} paths).`)
}
