import type { z } from 'zod'

/**
 * Who may call an operation. `read` includes `read_only` API tokens; `write` is
 * any other token or a browser session; `session` is browser-only (Bearer
 * tokens get 401/403); `peer` authenticates inside the route with a Bro Space
 * peer token; `public` needs no credentials.
 */
export type ApiAccess =
  | 'public'
  | 'read'
  | 'write'
  | 'remote_exec'
  | 'authorize_keys'
  | 'session'
  | 'peer'

export type ApiMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

/**
 * Every operation states how agents reach it over MCP: the tool that covers
 * it, or why there deliberately is none. The coverage test fails on an unknown
 * tool, so a new route cannot ship without this decision.
 */
export type McpCoverage = { tool: string } | { none: string }

export type ApiParam = {
  description: string
  /** Defaults to a plain string. */
  schema?: z.ZodType
  required?: boolean
}

export type ApiResponse = {
  description: string
  /** Defaults to application/json; `null` = no body. */
  contentType?: string | null
  example?: unknown
}

export type ApiOperation = {
  method: ApiMethod
  /** OpenAPI path template, e.g. `/api/backups/{id}`. */
  path: string
  tag: string
  summary: string
  description?: string
  access: ApiAccess
  /** Path parameters are derived from `path`; describe only the unclear ones. */
  params?: Record<string, string>
  query?: Record<string, ApiParam>
  headers?: Record<string, ApiParam>
  /** The same Zod schema the route parses, never a copy. */
  body?: z.ZodType
  bodyRequired?: boolean
  /** Request content type; defaults to application/json. */
  bodyContentType?: string
  /** Example request body, also used for the curl example. */
  example?: unknown
  /** Keyed by status code. 400/401/403/404 error shapes are added by the builder. */
  responses: Record<number, ApiResponse>
  mcp: McpCoverage
}
