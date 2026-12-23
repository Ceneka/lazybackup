import { describe, expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { isPublicPath } from '@/lib/auth/public-paths'
import { isReadOnlyApiException } from '@/lib/auth/permissions'

// Registry imports schemas that transitively touch the DB module; point libsql
// at memory before importing anything app-side so tests never create data.db.
process.env.DATABASE_URL = 'file::memory:'

const { ALL_OPERATIONS, MCP_ONLY_TOOLS } = await import('./operations')
const { buildOpenApiDocument } = await import('./build')
const { renderApiReference, renderMcpToolsTable, MCP_TOOLS_START, MCP_TOOLS_END } =
  await import('./markdown')
const { collectMcpTools } = await import('./mcp-tools')

const API_DIR = path.resolve(import.meta.dir, '../../../app/api')
const ROOT = path.resolve(import.meta.dir, '../../../..')
const SYNC_MESSAGE =
  'Generated API docs are stale. Run `bun run docs:api` and see `.claude/skills/api-sync/SKILL.md`.'

const METHOD_EXPORT =
  /^export\s+(?:async\s+)?function\s+(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)\b/gm
const CONST_EXPORT =
  /^export\s+const\s+(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)\b/gm
const REEXPORT = /^export\s*\{([^}]*)\}/gm
const METHOD_NAMES = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const
type Method = (typeof METHOD_NAMES)[number]

function routeFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) return routeFiles(full)
    return entry.name === 'route.ts' ? [full] : []
  })
}

function apiPathForFile(file: string): string {
  const relative = path.relative(API_DIR, path.dirname(file))
  if (!relative) return '/api'
  const segments = relative.split(path.sep).map((segment) =>
    segment.startsWith('[') && segment.endsWith(']')
      ? `{${segment.slice(1, -1)}}`
      : segment
  )
  return `/api/${segments.join('/')}`
}

function exportedMethods(source: string): Method[] {
  const found = new Set<Method>()
  for (const match of source.matchAll(METHOD_EXPORT)) {
    if (METHOD_NAMES.includes(match[1] as Method)) found.add(match[1] as Method)
  }
  for (const match of source.matchAll(CONST_EXPORT)) {
    if (METHOD_NAMES.includes(match[1] as Method)) found.add(match[1] as Method)
  }
  for (const match of source.matchAll(REEXPORT)) {
    for (const specifier of match[1]!.split(',')) {
      const alias = specifier.trim().split(/\s+as\s+/i)[1]?.trim()
      if (alias && METHOD_NAMES.includes(alias as Method)) found.add(alias as Method)
    }
  }
  return [...found]
}

const scannedRoutes = routeFiles(API_DIR)
  .filter((file) => !apiPathForFile(file).includes('['))
  .map((file) => {
    const source = readFileSync(file, 'utf8')
    const urlPath = apiPathForFile(file)
    return { file, urlPath, methods: exportedMethods(source), source }
  })
  .filter((route) => !route.urlPath.includes('{...notFound}'))

describe('operation registry coverage', () => {
  test('the scan finds API route files', () => {
    expect(scannedRoutes.length).toBeGreaterThan(50)
  })

  test('every exported route method has exactly one operation and vice versa', () => {
    const routeKeys = new Map<string, string[]>()
    for (const route of scannedRoutes) {
      for (const method of route.methods) {
        const key = `${method} ${route.urlPath}`
        routeKeys.set(key, [...(routeKeys.get(key) ?? []), route.file])
      }
    }
    const opKeys = new Map<string, number>()
    for (const op of ALL_OPERATIONS) {
      const key = `${op.method} ${op.path}`
      opKeys.set(key, (opKeys.get(key) ?? 0) + 1)
    }

    const problems: string[] = []
    for (const [key, files] of routeKeys) {
      const count = opKeys.get(key) ?? 0
      if (count !== 1) {
        problems.push(`${key}: ${count} operations (route ${path.relative(ROOT, files[0]!)})`)
      }
    }
    for (const [key, count] of opKeys) {
      if (count !== 1) problems.push(`${key}: duplicated ${count} times in registry`)
      if (!routeKeys.has(key)) problems.push(`${key}: operation has no route file`)
    }
    expect(problems).toEqual([])
  })

  test('every route that parses a JSON body has a body schema on an operation', () => {
    const problems: string[] = []
    for (const route of scannedRoutes) {
      const parsesJson =
        /\brequest\.json\s*\(/.test(route.source) ||
        /\breadCappedRequestJson\s*\(/.test(route.source)
      if (!parsesJson) continue
      const ops = ALL_OPERATIONS.filter((op) => op.path === route.urlPath)
      if (!ops.some((op) => op.body !== undefined)) {
        problems.push(`${route.urlPath}: route parses JSON but no operation has a body schema`)
      }
    }
    expect(problems).toEqual([])
  })

  test('every operation declares a non-empty mcp decision', () => {
    const problems: string[] = []
    for (const op of ALL_OPERATIONS) {
      if ('tool' in op.mcp) {
        if (!op.mcp.tool.trim()) problems.push(`${op.method} ${op.path}: empty MCP tool`)
      } else if (!op.mcp.none.trim()) {
        problems.push(`${op.method} ${op.path}: empty MCP none reason`)
      }
    }
    expect(problems).toEqual([])
  })

  test('every mcp.tool is a registered MCP tool', () => {
    const registered = new Set(collectMcpTools().map((tool) => tool.name))
    const missing = [
      ...new Set(
        ALL_OPERATIONS.filter((op) => 'tool' in op.mcp)
          .map((op) => ('tool' in op.mcp ? op.mcp.tool : ''))
          .filter((tool) => !registered.has(tool))
      ),
    ].sort()
    if (missing.length > 0) {
      throw new Error(`Operations reference MCP tools that are not registered: ${missing.join(', ')}`)
    }
  })

  test('every registered MCP tool is referenced by an operation or MCP_ONLY_TOOLS', () => {
    const referenced = new Set(
      ALL_OPERATIONS.filter((op) => 'tool' in op.mcp).map((op) =>
        'tool' in op.mcp ? op.mcp.tool : ''
      )
    )
    const unreferenced = collectMcpTools()
      .map((tool) => tool.name)
      .filter((name) => !referenced.has(name) && !(name in MCP_ONLY_TOOLS))
    expect(unreferenced).toEqual([])
  })

  test('read_only tokens see a tool exactly when they may call an operation it covers', () => {
    const readable = new Set(
      ALL_OPERATIONS.filter((op) => op.access === 'read' && 'tool' in op.mcp).map((op) =>
        'tool' in op.mcp ? op.mcp.tool : ''
      )
    )
    const covered = new Set(
      ALL_OPERATIONS.map((op) => ('tool' in op.mcp ? op.mcp.tool : ''))
    )
    const mismatched = collectMcpTools()
      .filter((tool) => covered.has(tool.name))
      .filter((tool) => (tool.access === 'read') !== readable.has(tool.name))
      .map((tool) => `${tool.name}: ${tool.access}`)
    expect(mismatched).toEqual([])
  })

  test('MCP_ONLY_TOOLS entries have honest reasons', () => {
    for (const [name, reason] of Object.entries(MCP_ONLY_TOOLS)) {
      expect(name.trim().length).toBeGreaterThan(0)
      expect(reason.trim().length).toBeGreaterThan(0)
    }
  })

  test('MCP tools table renders tool, access and description', () => {
    const tools = collectMcpTools()
    const table = renderMcpToolsTable(tools)
    expect(table.split('\n')[0]).toBe('| Tool | Access | What it does |')
    for (const tool of tools) {
      expect(table).toContain(`| \`${tool.name}\` | ${tool.access} |`)
    }
    expect(renderMcpToolsTable(tools)).toBe(table)
  })
})

describe('access levels agree with auth gates', () => {
  const samplePath = (template: string) => template.replace(/\{[^}]+\}/g, 'sample-id')

  test('public and peer operations are public-path routes; gated operations are not', () => {
    const problems: string[] = []
    for (const op of ALL_OPERATIONS) {
      const url = samplePath(op.path)
      const publicPath = isPublicPath(url)
      const shouldBePublic = op.access === 'public' || op.access === 'peer'
      if (publicPath !== shouldBePublic) {
        problems.push(
          `${op.method} ${op.path}: access=${op.access} but isPublicPath=${publicPath}`
        )
      }
    }
    expect(problems).toEqual([])
  })

  test('non-GET read operations are allowed for read_only tokens', () => {
    const nonGetRead = ALL_OPERATIONS.filter(
      (op) => op.access === 'read' && op.method !== 'GET'
    )
    expect(nonGetRead.length).toBeGreaterThan(0)
    for (const op of nonGetRead) {
      expect(
        isReadOnlyApiException(op.method, samplePath(op.path)),
        `${op.method} ${op.path} should be a read_only exception`
      ).toBe(true)
    }
  })

  test('non-GET write, remote_exec and session operations are not read_only exceptions', () => {
    for (const op of ALL_OPERATIONS) {
      if (op.access !== 'write' && op.access !== 'remote_exec' && op.access !== 'session') {
        continue
      }
      if (op.method === 'GET') continue
      expect(
        isReadOnlyApiException(op.method, samplePath(op.path)),
        `${op.method} ${op.path} (${op.access}) must not be allowed for read_only`
      ).toBe(false)
    }
  })

  test('authorize_keys operations are the authorize-key exception', () => {
    const ops = ALL_OPERATIONS.filter((op) => op.access === 'authorize_keys')
    expect(ops.length).toBeGreaterThan(0)
    for (const op of ops) {
      expect(isReadOnlyApiException(op.method, samplePath(op.path))).toBe(true)
    }
  })

  test('GET routes that hand out backup data are write access', () => {
    const getData = ALL_OPERATIONS.filter((op) => op.method === 'GET' && op.access === 'write')
    expect(getData.map((op) => op.path).sort()).toEqual(
      [
        '/api/history/{id}/download',
        '/api/history/{id}/files',
        '/api/history/{id}/files/download',
      ].sort()
    )
  })

  test('/api/openapi.json is not a public path', () => {
    expect(isPublicPath('/api/openapi.json')).toBe(false)
    expect(isPublicPath('/api/openapi.json/')).toBe(false)
  })
})

describe('generated docs are in sync', () => {
  const doc = buildOpenApiDocument()

  test('docs/api-reference.md matches the renderer', () => {
    const file = path.join(ROOT, 'docs', 'api-reference.md')
    if (!existsSync(file)) throw new Error(`docs/api-reference.md is missing. ${SYNC_MESSAGE}`)
    const current = readFileSync(file, 'utf8')
    const expected = renderApiReference(doc)
    if (current !== expected) throw new Error(SYNC_MESSAGE)
  })

  test('docs/mcp.md mcp-tools block matches the renderer when markers exist', () => {
    const file = path.join(ROOT, 'docs', 'mcp.md')
    if (!existsSync(file)) return
    const current = readFileSync(file, 'utf8')
    const start = current.indexOf(MCP_TOOLS_START)
    const end = start >= 0 ? current.indexOf(MCP_TOOLS_END, start) : -1
    if (start < 0 || end < 0) return
    const expected = renderMcpToolsTable(collectMcpTools())
    const block = current.slice(start + MCP_TOOLS_START.length, end).trim()
    if (block !== expected.trim()) throw new Error(`docs/mcp.md mcp-tools block is stale. ${SYNC_MESSAGE}`)
  })
})
