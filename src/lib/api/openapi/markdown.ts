import type { McpToolInfo } from './mcp-tools'
import type { OpenApiDocument } from './build'

export const MCP_TOOLS_START = '<!-- mcp-tools:start -->'
export const MCP_TOOLS_END = '<!-- mcp-tools:end -->'

type Schema = Record<string, unknown>

type OpenApiParameter = {
  name: string
  in: string
  required?: boolean
  description?: string
  schema?: Schema
}

type OpenApiMedia = {
  schema?: Schema
  example?: unknown
}

type OpenApiRequestBody = {
  required?: boolean
  content?: Record<string, OpenApiMedia>
}

type OpenApiResponse = {
  $ref?: string
  description?: string
  content?: Record<string, OpenApiMedia>
}

const REF_RESPONSE_DESCRIPTIONS: Record<string, string> = {
  BadRequest: 'Bad request or validation error',
  Unauthorized: 'Missing or invalid credentials',
  Forbidden: 'Token permissions or step-up refused the request',
  NotFound: 'Resource not found',
  TooManyRequests: 'Rate limited; see Retry-After',
}

function responseDescription(response: OpenApiResponse): string {
  if (response.description) return response.description
  if (response.$ref) {
    const name = response.$ref.split('/').pop() ?? ''
    return REF_RESPONSE_DESCRIPTIONS[name] ?? name
  }
  return ''
}

type OpenApiOperation = {
  operationId: string
  tags?: string[]
  summary?: string
  description?: string
  parameters?: OpenApiParameter[]
  requestBody?: OpenApiRequestBody
  responses?: Record<string, OpenApiResponse>
  'x-lazybackup-access'?: string
  'x-mcp-tool'?: string | null
  'x-mcp-none'?: string
}

const METHOD_ORDER = ['get', 'post', 'put', 'patch', 'delete']

function schemaType(schema: Schema | undefined): string {
  if (!schema || typeof schema !== 'object') return 'any'
  if (typeof schema.$ref === 'string') return schema.$ref.split('/').pop() ?? 'object'
  if (Array.isArray(schema.anyOf)) {
    const parts = (schema.anyOf as Schema[]).map(schemaType)
    return [...new Set(parts)].join(' | ')
  }
  if (Array.isArray(schema.oneOf)) {
    const parts = (schema.oneOf as Schema[]).map(schemaType)
    return [...new Set(parts)].join(' | ')
  }
  if (Array.isArray(schema.enum)) {
    const base = typeof schema.type === 'string' ? schema.type : 'string'
    return base
  }
  if (schema.type === 'array') {
    const items = schema.items as Schema | undefined
    return `${schemaType(items)}[]`
  }
  if (Array.isArray(schema.type)) {
    return (schema.type as string[]).map((part) => (part === 'string' && schema.format === 'binary' ? 'binary' : part)).join(' | ')
  }
  if (typeof schema.type === 'string') {
    if (schema.type === 'string' && schema.format === 'binary') return 'binary'
    return schema.type
  }
  if (schema.properties) return 'object'
  return 'any'
}

function schemaNotes(schema: Schema | undefined, extra?: string): string {
  if (!schema) return extra ?? ''
  const notes: string[] = []
  if (typeof schema.description === 'string' && schema.description.trim()) {
    notes.push(schema.description.trim())
  }
  if (extra) notes.push(extra)
  // `X | null` keeps its limits on the non-null branch.
  const branches = ((schema.anyOf as Schema[] | undefined) ?? []).filter(
    (branch) => branch.type !== 'null'
  )
  if (branches.length === 1) schema = { ...branches[0], ...schema }
  if (Array.isArray(schema.enum)) {
    notes.push(`enum: ${(schema.enum as unknown[]).map((v) => `\`${String(v)}\``).join(', ')}`)
  }
  if (schema.default !== undefined) {
    notes.push(`default: \`${JSON.stringify(schema.default)}\``)
  }
  if (typeof schema.minLength === 'number' && schema.minLength > 1) {
    notes.push(`min ${schema.minLength} chars`)
  }
  if (typeof schema.maxLength === 'number') {
    notes.push(`max ${schema.maxLength} chars`)
  }
  if (typeof schema.minimum === 'number' || typeof schema.maximum === 'number') {
    const min = typeof schema.minimum === 'number' ? schema.minimum : undefined
    const max = typeof schema.maximum === 'number' ? schema.maximum : undefined
    if (min !== undefined && max !== undefined) notes.push(`${min}–${max}`)
    else if (min !== undefined) notes.push(`≥ ${min}`)
    else if (max !== undefined) notes.push(`≤ ${max}`)
  }
  return notes.join(' · ')
}

function cell(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
}

function exampleFromSchema(schema: Schema | undefined, depth = 0): unknown {
  if (!schema || typeof schema !== 'object' || depth > 4) return {}
  if (schema.example !== undefined) return schema.example
  if (Array.isArray(schema.enum) && schema.enum.length > 0) return schema.enum[0]
  if (Array.isArray(schema.anyOf)) {
    const branches = schema.anyOf as Schema[]
    const nonNull = branches.find((b) => b.type !== 'null') ?? branches[0]
    return exampleFromSchema(nonNull, depth + 1)
  }
  if (Array.isArray(schema.oneOf)) {
    return exampleFromSchema((schema.oneOf as Schema[])[0], depth + 1)
  }
  switch (schema.type) {
    case 'string':
      if (schema.format === 'date-time') return '2026-01-01T00:00:00.000Z'
      return 'string'
    case 'integer':
    case 'number':
      return 0
    case 'boolean':
      return true
    case 'null':
      return null
    case 'array':
      return []
    case 'object':
    default: {
      const properties = (schema.properties ?? {}) as Record<string, Schema>
      const required = Array.isArray(schema.required) ? (schema.required as string[]) : []
      const out: Record<string, unknown> = {}
      for (const name of required) {
        out[name] = exampleFromSchema(properties[name], depth + 1)
      }
      return out
    }
  }
}

function shellQuoteSingle(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

function curlExample(
  method: string,
  path: string,
  operation: OpenApiOperation
): string {
  const access = operation['x-lazybackup-access'] ?? 'read'
  const parameters = operation.parameters ?? []
  let url = `$LB_URL${path.replace(/\{([^}]+)\}/g, '<$1>')}`
  const queryParts: string[] = []
  for (const parameter of parameters) {
    if (parameter.in !== 'query' || !parameter.required) continue
    const type = schemaType(parameter.schema)
    if (type.endsWith('[]')) {
      queryParts.push(`${parameter.name}=<${parameter.name}>1&${parameter.name}=<${parameter.name}>2`)
    } else {
      queryParts.push(`${parameter.name}=<${parameter.name}>`)
    }
  }
  if (queryParts.length > 0) url += `?${queryParts.join('&')}`

  const lines: string[] = []
  const first: string[] = ['curl -sS']
  if (method.toUpperCase() !== 'GET') first.push(`-X ${method.toUpperCase()}`)
  first.push(`"${url}"`)
  lines.push(first.join(' '))

  if (access === 'session') {
    lines.push('  -b "lb_session=$LB_SESSION"')
  } else if (access === 'peer') {
    lines.push('  -H "Authorization: Bearer $LB_PEER_TOKEN"')
  } else if (access !== 'public') {
    lines.push('  -H "Authorization: Bearer $LB_TOKEN"')
  }

  const body = operation.requestBody
  if (body) {
    const entries = Object.entries(body.content ?? {})
    const [contentType, media] = entries[0] ?? ['application/json', {}]
    if (contentType === 'application/octet-stream') {
      lines.push('  -H "Content-Type: application/octet-stream"')
      lines.push('  --data-binary @file.bin')
    } else {
      lines.push(`  -H "Content-Type: ${contentType}"`)
      const example = media.example !== undefined ? media.example : exampleFromSchema(media.schema)
      const json = JSON.stringify(example)
      lines.push(`  -d ${shellQuoteSingle(json)}`)
    }
  }
  return lines.join(' \\\n')
}

function renderBodyTable(schema: Schema): string[] {
  const properties = schema.properties as Record<string, Schema> | undefined
  if (!properties || Object.keys(properties).length === 0) {
    if (schema.anyOf || schema.oneOf) {
      const branches = (schema.anyOf ?? schema.oneOf) as Schema[]
      const out: string[] = []
      for (const [index, branch] of branches.entries()) {
        const label = `Option ${index + 1}: ${schemaType(branch)}`
        out.push(`**${label}**`, '')
        out.push(...renderBodyTable(branch), '')
      }
      return out
    }
    return ['Free-form JSON body.', '']
  }
  const required = new Set(Array.isArray(schema.required) ? (schema.required as string[]) : [])
  const lines = ['| Field | Type | Required | Notes |', '|-------|------|----------|-------|']
  for (const [name, prop] of Object.entries(properties)) {
    lines.push(
      `| \`${name}\` | ${cell(schemaType(prop))} | ${required.has(name) ? 'yes' : 'no'} | ${cell(schemaNotes(prop))} |`
    )
  }
  lines.push('')
  return lines
}

function renderOperation(method: string, path: string, operation: OpenApiOperation): string[] {
  const lines: string[] = []
  const summary = operation.summary ? ` — ${operation.summary}` : ''
  lines.push(`### \`${method.toUpperCase()} ${path}\`${summary}`, '')
  if (operation.description) lines.push(operation.description, '')
  const access = operation['x-lazybackup-access'] ?? 'unknown'
  const mcp =
    operation['x-mcp-tool'] != null
      ? `\`${operation['x-mcp-tool']}\``
      : operation['x-mcp-none']
        ? `none — ${operation['x-mcp-none']}`
        : 'none'
  lines.push(`**Access:** \`${access}\` · **MCP:** ${mcp}`, '')

  const parameters = operation.parameters ?? []
  if (parameters.length > 0) {
    lines.push('**Parameters**', '')
    lines.push('| Name | In | Type | Required | Description |', '|------|----|------|----------|-------------|')
    for (const parameter of parameters) {
      lines.push(
        `| \`${parameter.name}\` | ${parameter.in} | ${cell(schemaType(parameter.schema))} | ${parameter.required ? 'yes' : 'no'} | ${cell(parameter.description ?? '')} |`
      )
    }
    lines.push('')
  }

  const requestBody = operation.requestBody
  if (requestBody) {
    const entries = Object.entries(requestBody.content ?? {})
    const [contentType, media] = entries[0] ?? ['application/json', {}]
    if (contentType !== 'application/json') {
      lines.push(`**Body:** raw \`${contentType}\` (${requestBody.required ? 'required' : 'optional'})`, '')
    } else {
      lines.push(
        `**Body** (${requestBody.required ? 'required' : 'optional'}, \`application/json\`)`,
        ''
      )
      lines.push(...renderBodyTable(media.schema ?? {}))
    }
  }

  lines.push('**Example**', '')
  lines.push('```bash', curlExample(method, path, operation), '```', '')

  const responses = operation.responses ?? {}
  if (Object.keys(responses).length > 0) {
    lines.push('**Responses**', '')
    for (const code of Object.keys(responses).sort((a, b) => Number(a) - Number(b))) {
      const response = responses[code]!
      const contentType = Object.keys(response.content ?? {})[0]
      const typeSuffix =
        contentType && contentType !== 'application/json' ? ` (\`${contentType}\`)` : ''
      lines.push(`- **${code}** — ${responseDescription(response)}${typeSuffix}`)
    }
    lines.push('')
    const successCode = Object.keys(responses)
      .map(Number)
      .sort((a, b) => a - b)
      .find((code) => code >= 200 && code < 300)
    const example = successCode
      ? responses[String(successCode)]?.content?.['application/json']?.example
      : undefined
    if (example !== undefined) {
      lines.push(`Example response (${successCode}):`, '')
      lines.push('```json', JSON.stringify(example, null, 2), '```', '')
    }
  }
  return lines
}

/** Render docs/api-reference.md from the OpenAPI document. Deterministic (no dates/versions). */
export function renderApiReference(doc: OpenApiDocument): string {
  const lines: string[] = []
  lines.push(
    '<!-- GENERATED FILE — do not edit. Run `bun run docs:api` after changing the operation registry or request schemas. -->',
    '',
    '# HTTP API reference',
    '',
    'Generated from the typed operation registry. The machine-readable document is served at [`/api/openapi.json`](/api/openapi.json); see [api.md](./api.md) for the quick start, token permissions and conventions.',
    '',
    'Curl examples assume `export LB_URL=http://localhost:3000` plus `LB_TOKEN` (API token from Settings → API & MCP), `LB_SESSION` (browser session cookie) or `LB_PEER_TOKEN` (Bro Space peer token, `lbpeer_…`) as needed. The MCP endpoint `/mcp` is documented in [mcp.md](./mcp.md).',
    '',
    '## Endpoint summary',
    ''
  )

  const tagOrder = doc.tags.map((tag) => tag.name)
  const byTag = new Map<string, Array<{ method: string; path: string; operation: OpenApiOperation }>>()
  for (const tag of tagOrder) byTag.set(tag, [])
  for (const path of Object.keys(doc.paths).sort()) {
    const methods = doc.paths[path] as Record<string, OpenApiOperation>
    for (const method of METHOD_ORDER) {
      if (!methods[method]) continue
      const operation = methods[method]!
      const tag = operation.tags?.[0] ?? 'Other'
      if (!byTag.has(tag)) {
        tagOrder.push(tag)
        byTag.set(tag, [])
      }
      byTag.get(tag)!.push({ method, path, operation })
    }
  }

  for (const tag of tagOrder) {
    const operations = byTag.get(tag) ?? []
    if (operations.length === 0) continue
    lines.push(`### ${tag}`, '')
    lines.push('| Method | Path | Access | MCP tool |', '|--------|------|--------|----------|')
    for (const { method, path, operation } of operations) {
      const mcp = operation['x-mcp-tool'] != null ? `\`${operation['x-mcp-tool']}\`` : '—'
      lines.push(
        `| \`${method.toUpperCase()}\` | \`${path}\` | ${operation['x-lazybackup-access'] ?? ''} | ${mcp} |`
      )
    }
    lines.push('')
  }

  lines.push('## Operations', '')
  for (const tag of tagOrder) {
    const operations = byTag.get(tag) ?? []
    if (operations.length === 0) continue
    lines.push(`## ${tag}`, '')
    for (const { method, path, operation } of operations) {
      lines.push(...renderOperation(method, path, operation))
    }
  }
  return `${lines.join('\n').trimEnd()}\n`
}

function shortDescription(description: string): string {
  const text = description.replace(/\s+/g, ' ').trim()
  const sentenceEnd = text.search(/\.(?:\s|$)/)
  let short = sentenceEnd >= 0 ? text.slice(0, sentenceEnd + 1) : text
  if (short.length < 20 && sentenceEnd >= 0) {
    const rest = text.slice(sentenceEnd + 1).trim()
    const nextEnd = rest.search(/\.(?:\s|$)/)
    short = `${short} ${nextEnd >= 0 ? rest.slice(0, nextEnd + 1) : rest}`
  }
  if (short.length > 220) short = `${short.slice(0, 217).trimEnd()}…`
  return short.replace(/\|/g, '\\|')
}

/** Render the MCP tools table (tool, access, what it does). Deterministic. */
export function renderMcpToolsTable(tools: readonly McpToolInfo[]): string {
  const sorted = [...tools].sort((a, b) => a.name.localeCompare(b.name))
  const lines = ['| Tool | Access | What it does |', '|------|--------|--------------|']
  for (const tool of sorted) {
    const description = shortDescription(tool.description)
    lines.push(`| \`${tool.name}\` | ${tool.access} | ${description} |`)
  }
  return `${lines.join('\n')}\n`
}
