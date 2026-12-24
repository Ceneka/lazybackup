import { z } from 'zod'
import { APP_VERSION } from '@/lib/app-version'
import type { ApiAccess, ApiOperation } from './types'
import { ALL_OPERATIONS } from './operations'

type JsonSchema = Record<string, unknown>

/** Remove JSON Schema dialect markers anywhere; OpenAPI 3.1 schemas use 2020-12 implicitly. */
function stripDialectMarkers(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripDialectMarkers)
  if (!value || typeof value !== 'object') return value
  const out: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (key === '$schema') continue
    out[key] = stripDialectMarkers(entry)
  }
  return out
}

/**
 * Convert a Zod schema to an OpenAPI 3.1 / JSON Schema 2020-12 object.
 *
 * Uses the input side (`io: 'input'`) because request bodies are documented as
 * the client sends them (defaults/transforms are server-side). A `preprocess`
 * wrapper sometimes emits an empty `{}` on the input side; the override falls
 * back to the inner output schema's type so the field is still documented.
 */
export function zodToJsonSchema(schema: z.ZodType): JsonSchema {
  const json = z.toJSONSchema(schema, {
    io: 'input',
    unrepresentable: 'any',
    reused: 'inline',
    override: (ctx) => {
      const target = ctx.jsonSchema as JsonSchema
      if (Object.keys(target).length > 0) return
      const def = (ctx.zodSchema as unknown as { _zod?: { def?: { type?: string; out?: z.ZodType } } })
        ._zod?.def
      if (def?.type !== 'preprocess' || !def.out) return
      try {
        const inner = z.toJSONSchema(def.out, {
          io: 'input',
          unrepresentable: 'any',
          reused: 'inline',
        }) as JsonSchema
        for (const [key, value] of Object.entries(inner)) {
          if (key === '$schema') continue
          target[key] = value
        }
      } catch {
        // Keep the unrepresentable fallback (`{}` = any JSON value).
      }
    },
  }) as JsonSchema
  return stripDialectMarkers(json) as JsonSchema
}

/** Stable operationId derived from method + path template. */
export function operationIdFor(method: string, path: string): string {
  const segments = path
    .replace(/^\/api/, '')
    .replace(/\{([^}]+)\}/g, (_m, name: string) => `-by-${name}`)
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
  const suffix = segments
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('')
  return `${method.toLowerCase()}${suffix}`
}

function pathParameterNames(path: string): string[] {
  return [...path.matchAll(/\{([^}]+)\}/g)].map((match) => match[1]!)
}

const ERROR_SCHEMA = { $ref: '#/components/schemas/Error' }

const SECURITY_FOR_ACCESS: Record<ApiAccess, Array<Record<string, string[]>>> = {
  public: [],
  read: [{ bearerAuth: [] }, { sessionCookie: [] }],
  write: [{ bearerAuth: [] }, { sessionCookie: [] }],
  remote_exec: [{ bearerAuth: [] }, { sessionCookie: [] }],
  authorize_keys: [{ bearerAuth: [] }, { sessionCookie: [] }],
  session: [{ sessionCookie: [] }],
  peer: [{ peerBearer: [] }],
}

function responseObject(
  status: number,
  response: { description: string; contentType?: string | null; example?: unknown }
): Record<string, unknown> {
  const description = response.description
  if (response.contentType === null) return { description }
  const isError = status >= 400
  const contentType = isError ? 'application/json' : (response.contentType ?? 'application/json')
  const media: Record<string, unknown> = {}
  if (isError) {
    media.schema = ERROR_SCHEMA
  } else if (contentType === 'application/octet-stream' || contentType.startsWith('image/')) {
    media.schema = { type: 'string', format: 'binary' }
  } else if (contentType === 'text/event-stream') {
    media.schema = { type: 'string' }
  } else if (contentType.startsWith('text/')) {
    media.schema = { type: 'string' }
  }
  if (response.example !== undefined) {
    media.example = response.example
  }
  return { description, content: { [contentType]: media } }
}

const SHARED_ERROR_RESPONSES: Record<number, string> = {
  400: '#/components/responses/BadRequest',
  401: '#/components/responses/Unauthorized',
  403: '#/components/responses/Forbidden',
  404: '#/components/responses/NotFound',
  429: '#/components/responses/TooManyRequests',
}

function buildOperation(op: ApiOperation, operationIds: Set<string>) {
  const operationId = operationIdFor(op.method, op.path)
  if (operationIds.has(operationId)) {
    throw new Error(`Duplicate operationId ${operationId} for ${op.method} ${op.path}`)
  }
  operationIds.add(operationId)

  const parameters: Record<string, unknown>[] = []
  for (const name of pathParameterNames(op.path)) {
    parameters.push({
      name,
      in: 'path',
      required: true,
      description: op.params?.[name] ?? name,
      schema: { type: 'string' },
    })
  }
  for (const [name, param] of Object.entries(op.query ?? {})) {
    parameters.push({
      name,
      in: 'query',
      required: param.required === true,
      description: param.description,
      schema: zodToJsonSchema(param.schema ?? z.string()),
    })
  }
  for (const [name, param] of Object.entries(op.headers ?? {})) {
    parameters.push({
      name,
      in: 'header',
      required: param.required === true,
      description: param.description,
      schema: zodToJsonSchema(param.schema ?? z.string()),
    })
  }

  let requestBody: Record<string, unknown> | undefined
  if (op.body || op.bodyContentType) {
    const contentType = op.bodyContentType ?? 'application/json'
    const schema = op.body
      ? zodToJsonSchema(op.body)
      : { type: 'string', format: 'binary' }
    const media: Record<string, unknown> = { schema }
    if (op.example !== undefined) media.example = op.example
    requestBody = {
      required: op.bodyRequired ?? true,
      content: { [contentType]: media },
    }
  }

  const responses: Record<string, unknown> = {}
  for (const [code, response] of Object.entries(op.responses)) {
    const status = Number(code)
    responses[code] = responseObject(status, response)
  }
  if (op.access !== 'public' && !responses['401']) {
    responses['401'] = { $ref: SHARED_ERROR_RESPONSES[401] }
  }
  if (
    (op.access === 'write' ||
      op.access === 'remote_exec' ||
      op.access === 'authorize_keys') &&
    !responses['403']
  ) {
    responses['403'] = { $ref: SHARED_ERROR_RESPONSES[403] }
  }
  const sortedResponses: Record<string, unknown> = {}
  for (const code of Object.keys(responses).sort((a, b) => Number(a) - Number(b))) {
    sortedResponses[code] = responses[code]
  }

  const operation: Record<string, unknown> = {
    operationId,
    tags: [op.tag],
    summary: op.summary,
    ...(op.description ? { description: op.description } : {}),
    ...(parameters.length ? { parameters } : {}),
    ...(requestBody ? { requestBody } : {}),
    responses: sortedResponses,
    security: SECURITY_FOR_ACCESS[op.access],
    'x-lazybackup-access': op.access,
    'x-mcp-tool': 'tool' in op.mcp ? op.mcp.tool : null,
    ...('none' in op.mcp ? { 'x-mcp-none': op.mcp.none } : {}),
  }
  return operation
}

export type OpenApiDocument = {
  openapi: '3.1.0'
  info: { title: string; version: string; description: string }
  tags: Array<{ name: string }>
  paths: Record<string, Record<string, unknown>>
  components: Record<string, unknown>
}

export function buildOpenApiDocument(
  operations: readonly ApiOperation[] = ALL_OPERATIONS
): OpenApiDocument {
  const paths: Record<string, Record<string, unknown>> = {}
  const operationIds = new Set<string>()
  const tags: string[] = []

  for (const op of operations) {
    if (!paths[op.path]) paths[op.path] = {}
    const method = op.method.toLowerCase()
    if (paths[op.path]![method]) {
      throw new Error(`Duplicate operation ${op.method} ${op.path}`)
    }
    paths[op.path]![method] = buildOperation(op, operationIds)
    if (!tags.includes(op.tag)) tags.push(op.tag)
  }

  const sortedPaths: Record<string, Record<string, unknown>> = {}
  for (const path of Object.keys(paths).sort()) sortedPaths[path] = paths[path]!

  return {
    openapi: '3.1.0',
    info: {
      title: 'LazyBackup API',
      version: APP_VERSION,
      description:
        'REST API for LazyBackup. Authenticate with an API token (`Authorization: Bearer lb_…`), a browser session cookie, or a Bro Space peer token where indicated. Request bodies are JSON unless documented otherwise. Error responses are `{ error, details? }`. Partial updates (`PUT` on backups, servers, S3 profiles and Git repos) merge: omitted keys keep the stored value. The MCP endpoint `/mcp` (Streamable HTTP, same Bearer auth) is documented in docs/api.md and docs/mcp.md.',
    },
    tags: tags.map((name) => ({ name })),
    paths: sortedPaths,
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'lb_ API token',
          description:
            'API token created in Settings → API & MCP. Optional permissions: remote_exec, read_only, authorize_keys.',
        },
        sessionCookie: {
          type: 'apiKey',
          in: 'cookie',
          name: 'lb_session',
          description: 'Browser session cookie (single operator, password and/or passkeys).',
        },
        peerBearer: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'lbpeer_ peer token',
          description: 'Bro Space peer bearer token, authenticated inside the route.',
        },
      },
      schemas: {
        Error: {
          type: 'object',
          required: ['error'],
          properties: {
            error: { type: 'string' },
            details: {
              description: 'Validation issues (Zod issues array) or extra fields',
            },
          },
        },
      },
      responses: {
        BadRequest: {
          description: 'Bad request or validation error',
          content: { 'application/json': { schema: ERROR_SCHEMA } },
        },
        Unauthorized: {
          description: 'Missing or invalid credentials',
          content: { 'application/json': { schema: ERROR_SCHEMA } },
        },
        Forbidden: {
          description: 'Token permissions or step-up refused the request',
          content: { 'application/json': { schema: ERROR_SCHEMA } },
        },
        NotFound: {
          description: 'Resource not found',
          content: { 'application/json': { schema: ERROR_SCHEMA } },
        },
        TooManyRequests: {
          description: 'Rate limited; see Retry-After',
          content: { 'application/json': { schema: ERROR_SCHEMA } },
        },
      },
    },
  }
}

/** Standard error response schema used by every 4xx/5xx response. */
export const OPENAPI_ERROR_SCHEMA = ERROR_SCHEMA
