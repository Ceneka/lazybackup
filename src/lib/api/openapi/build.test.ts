import { describe, expect, test } from 'bun:test'
import { APP_VERSION } from '@/lib/app-version'

process.env.DATABASE_URL = 'file::memory:'

const { buildOpenApiDocument, operationIdFor, zodToJsonSchema } = await import('./build')
const { ALL_OPERATIONS } = await import('./operations')
const { z } = await import('zod')

type Json = Record<string, unknown>

const doc = buildOpenApiDocument()
const ACCESS_VALUES = [
  'public',
  'read',
  'write',
  'remote_exec',
  'authorize_keys',
  'session',
  'peer',
]

function operationsOfDoc(): Array<{ path: string; method: string; op: Json }> {
  const out: Array<{ path: string; method: string; op: Json }> = []
  for (const [path, methods] of Object.entries(doc.paths)) {
    for (const [method, op] of Object.entries(methods as Record<string, Json>)) {
      out.push({ path, method, op })
    }
  }
  return out
}

function collectRefs(value: unknown, refs: string[]): void {
  if (Array.isArray(value)) {
    for (const item of value) collectRefs(item, refs)
    return
  }
  if (!value || typeof value !== 'object') return
  for (const [key, entry] of Object.entries(value as Json)) {
    if (key === '$ref' && typeof entry === 'string') refs.push(entry)
    else collectRefs(entry, refs)
  }
}

function resolvePointer(pointer: string): unknown {
  const parts = pointer.replace(/^#\//, '').split('/')
  let current: unknown = doc
  for (const part of parts) {
    if (!current || typeof current !== 'object') return undefined
    current = (current as Json)[part]
  }
  return current
}

function checkSchemaSanity(schema: unknown, at: string): string[] {
  const problems: string[] = []
  if (schema === undefined || schema === null) return problems
  if (typeof schema !== 'object' || Array.isArray(schema)) {
    return [`${at}: schema is not an object`]
  }
  const s = schema as Json
  if ('$schema' in s) problems.push(`${at}: nested $schema`)
  if (s.type !== undefined) {
    const types = Array.isArray(s.type) ? s.type : [s.type]
    const allowed = ['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']
    for (const type of types) {
      if (!allowed.includes(String(type))) problems.push(`${at}: invalid type ${String(type)}`)
    }
  }
  if (s.properties !== undefined) {
    if (typeof s.properties !== 'object' || Array.isArray(s.properties)) {
      problems.push(`${at}: properties is not an object`)
    } else {
      for (const [name, child] of Object.entries(s.properties as Json)) {
        problems.push(...checkSchemaSanity(child, `${at}.properties.${name}`))
      }
    }
  }
  if (s.required !== undefined) {
    if (!Array.isArray(s.required) || s.required.some((v) => typeof v !== 'string')) {
      problems.push(`${at}: required must be a string array`)
    }
  }
  if (s.items !== undefined) problems.push(...checkSchemaSanity(s.items, `${at}.items`))
  for (const key of ['anyOf', 'oneOf', 'allOf']) {
    if (Array.isArray(s[key])) {
      ;(s[key] as unknown[]).forEach((child, index) =>
        problems.push(...checkSchemaSanity(child, `${at}.${key}[${index}]`))
      )
    }
  }
  if (s.enum !== undefined && !Array.isArray(s.enum)) problems.push(`${at}: enum must be an array`)
  return problems
}

describe('OpenAPI document structure', () => {
  test('document header and components', () => {
    expect(doc.openapi).toBe('3.1.0')
    expect(doc.info.title).toBe('LazyBackup API')
    expect(doc.info.version).toBe(APP_VERSION)
    expect(doc.info.description.length).toBeGreaterThan(20)
    expect(Array.isArray(doc.tags)).toBe(true)
    const schemes = (doc.components as Json).securitySchemes as Json
    expect(Object.keys(schemes).sort()).toEqual(['bearerAuth', 'peerBearer', 'sessionCookie'])
    expect((schemes.bearerAuth as Json).type).toBe('http')
    expect((schemes.sessionCookie as Json).name).toBe('lb_session')
    const errorSchema = ((doc.components as Json).schemas as Json).Error as Json
    expect(errorSchema.required).toEqual(['error'])
    expect(Object.keys(errorSchema.properties as Json)).toContain('details')
  })

  test('operations have unique operationIds and valid shapes', () => {
    const ids = new Set<string>()
    const tagNames = new Set(doc.tags.map((tag) => tag.name))
    for (const { path, method, op } of operationsOfDoc()) {
      expect(path.startsWith('/'), `${method} ${path}`).toBe(true)
      expect(['get', 'post', 'put', 'patch', 'delete']).toContain(method)
      expect(typeof op.operationId).toBe('string')
      expect(ids.has(op.operationId as string), `duplicate ${op.operationId}`).toBe(false)
      ids.add(op.operationId as string)
      expect(op.operationId).toBe(operationIdFor(method.toUpperCase(), path))
      expect((op.tags as string[]).length).toBeGreaterThan(0)
      expect(tagNames.has((op.tags as string[])[0]!)).toBe(true)
      expect(typeof op.summary).toBe('string')
      expect((op.summary as string).length).toBeGreaterThan(0)
      expect(ACCESS_VALUES).toContain(op['x-lazybackup-access'])
      expect('x-mcp-tool' in op).toBe(true)
      const responses = op.responses as Json
      expect(Object.keys(responses).length).toBeGreaterThan(0)
      for (const [code, response] of Object.entries(responses)) {
        expect(Number.isInteger(Number(code))).toBe(true)
        const r = response as Json
        expect(typeof r.$ref === 'string' || typeof r.description === 'string').toBe(true)
      }
      expect(Array.isArray(op.security)).toBe(true)
      const params = (op.parameters ?? []) as Json[]
      const pathVars = [...path.matchAll(/\{([^}]+)\}/g)].map((m) => m[1])
      const declaredPath = params.filter((p) => p.in === 'path').map((p) => p.name)
      expect(declaredPath.sort()).toEqual(pathVars.sort())
      for (const parameter of params) {
        expect(typeof parameter.required).toBe('boolean')
        if (parameter.in === 'path') expect(parameter.required).toBe(true)
        expect(['path', 'query', 'header']).toContain(parameter.in)
        expect(checkSchemaSanity(parameter.schema, `${op.operationId} parameter ${parameter.name}`)).toEqual([])
      }
      if (op.requestBody) {
        const body = op.requestBody as Json
        const content = body.content as Record<string, { schema?: Json }>
        expect(Object.keys(content).length).toBeGreaterThan(0)
        for (const [mediaType, media] of Object.entries(content)) {
          expect(mediaType.length).toBeGreaterThan(0)
          expect(media.schema).toBeDefined()
          expect(checkSchemaSanity(media.schema, `${op.operationId} body ${mediaType}`)).toEqual([])
        }
      }
    }
    expect(ids.size).toBe(ALL_OPERATIONS.length)
  })

  test('security matches access', () => {
    for (const { method, path, op } of operationsOfDoc()) {
      const access = op['x-lazybackup-access']
      const security = op.security as Array<Record<string, string[]>>
      if (access === 'public') {
        expect(security, `${method} ${path}`).toEqual([])
      } else if (access === 'session') {
        expect(security, `${method} ${path}`).toEqual([{ sessionCookie: [] }])
      } else if (access === 'peer') {
        expect(security, `${method} ${path}`).toEqual([{ peerBearer: [] }])
      } else {
        expect(security, `${method} ${path}`).toEqual([
          { bearerAuth: [] },
          { sessionCookie: [] },
        ])
      }
    }
  })

  test('every $ref resolves and every JSON Schema is sane', () => {
    const refs: string[] = []
    collectRefs(doc, refs)
    expect(refs.length).toBeGreaterThan(0)
    for (const ref of refs) {
      expect(resolvePointer(ref), `unresolved $ref ${ref}`).toBeDefined()
    }
    const schemaProblems: string[] = []
    for (const { path, method, op } of operationsOfDoc()) {
      const parameters = (op.parameters ?? []) as Json[]
      for (const parameter of parameters) {
        schemaProblems.push(
          ...checkSchemaSanity(parameter.schema, `${method} ${path} param ${parameter.name}`)
        )
      }
      const body = op.requestBody as Json | undefined
      if (body) {
        for (const [mediaType, media] of Object.entries(
          body.content as Record<string, { schema?: unknown }>
        )) {
          schemaProblems.push(
            ...checkSchemaSanity(media.schema, `${method} ${path} body ${mediaType}`)
          )
        }
      }
    }
    expect(schemaProblems).toEqual([])
  })

  test('partial-update bodies are all optional', () => {
    for (const [method, path] of [
      ['put', '/api/backups/{id}'],
      ['put', '/api/servers/{id}'],
      ['put', '/api/s3-profiles/{id}'],
      ['put', '/api/git-repos/{id}'],
    ] as const) {
      const op = (doc.paths[path] as Record<string, Json>)[method]!
      const body = op.requestBody as Json
      const schema = (body.content as Record<string, { schema: Json }>)['application/json']!.schema
      expect(schema.required ?? [], `${method} ${path}`).toEqual([])
      expect(Object.keys(schema.properties as Json).length).toBeGreaterThan(0)
    }
  })

  test('preprocess fields show their real type on the input side', () => {
    const schema = zodToJsonSchema(
      z.object({
        dbPort: z.preprocess((v) => v, z.coerce.number().int().min(1).max(65535).nullable()),
        flag: z.preprocess((v) => v, z.coerce.string()),
      })
    )
    const props = schema.properties as Record<string, Json>
    expect(props.dbPort).toMatchObject({
      anyOf: [{ type: 'integer' }, { type: 'null' }],
    })
    expect(props.flag).toMatchObject({ type: 'string' })
    expect(JSON.stringify(schema)).not.toContain('$schema')
  })
})
