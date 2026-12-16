import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test'
import { createClient } from '@libsql/client'
import { drizzle } from 'drizzle-orm/libsql'
import fs from 'fs/promises'
import os from 'os'
import path from 'path'
import { NextRequest } from 'next/server'
import * as realDb from '@/lib/db'
import * as schema from '@/lib/db/schema'

const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-audit-route-'))
const dbPath = path.join(dir, 'data.db')
const previousDatabaseUrl = process.env.DATABASE_URL
process.env.DATABASE_URL = `file:${dbPath}`

const client = createClient({ url: `file:${dbPath}` })
const testDb = drizzle(client, { schema })

mock.module('@/lib/db', () => ({ db: testDb }))
const { runMigration } = await import('@/lib/db/migrate')
const { GET: listAudit } = await import('@/app/api/audit/route')
const { apiTokens, auditLog } = schema

function request(query = '', headers: Record<string, string> = {}): NextRequest {
  return new NextRequest(`http://127.0.0.1/api/audit${query}`, { headers })
}

beforeAll(async () => {
  await runMigration()
  await testDb.insert(apiTokens).values([
    {
      id: 'tok-1',
      name: 'agent-one',
      tokenHash: 'hash-1',
      tokenPrefix: 'lb_one',
      permissions: '[]',
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
    },
    {
      id: 'tok-2',
      name: 'agent-two',
      tokenHash: 'hash-2',
      tokenPrefix: 'lb_two',
      permissions: '[]',
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
    },
  ])

  await testDb.insert(auditLog).values([
    {
      id: 'a-1',
      tokenId: 'tok-1',
      tokenName: 'agent-one',
      action: 'run_backup',
      detail: 'cfg-1',
      ok: true,
      createdAt: new Date('2026-08-10T10:00:00.000Z'),
    },
    {
      id: 'a-2',
      tokenId: 'tok-2',
      tokenName: 'agent-two',
      action: 'delete_backup',
      detail: 'missing backup',
      ok: false,
      createdAt: new Date('2026-08-10T10:00:00.000Z'),
    },
    {
      id: 'a-3',
      tokenId: null,
      tokenName: 'session',
      action: 'exec_command',
      detail: 'srv-1',
      ok: true,
      createdAt: new Date('2026-08-11T09:00:00.000Z'),
    },
    {
      id: 'a-4',
      tokenId: 'tok-1',
      tokenName: 'agent-one',
      action: 'run_backup',
      detail: 'cfg-2',
      ok: true,
      createdAt: new Date('2026-08-11T09:00:00.000Z'),
    },
    {
      id: 'a-5',
      tokenId: 'tok-2',
      tokenName: 'agent-two',
      action: 'run_backup',
      detail: 'cfg-3',
      ok: true,
      createdAt: new Date('2026-08-12T12:00:00.000Z'),
    },
  ])
})

afterAll(async () => {
  mock.module('@/lib/db', () => realDb)
  client.close()
  if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL
  else process.env.DATABASE_URL = previousDatabaseUrl
  await fs.rm(dir, { recursive: true, force: true })
})

type AuditBody = {
  entries: Array<{
    id: string
    tokenId: string | null
    tokenName: string | null
    action: string
    detail: string | null
    ok: boolean
    createdAt: string
  }>
  nextCursor: string | null
  actions: string[]
}

describe('GET /api/audit', () => {
  test('paginates newest-first over (createdAt desc, id desc) with a cursor', async () => {
    const firstRes = await listAudit(request('?limit=2'))
    expect(firstRes.status).toBe(200)
    const first = (await firstRes.json()) as AuditBody
    expect(first.entries.map((entry) => entry.id)).toEqual(['a-5', 'a-4'])
    expect(first.entries[0]).toMatchObject({
      tokenId: 'tok-2',
      tokenName: 'agent-two',
      action: 'run_backup',
      detail: 'cfg-3',
      ok: true,
      createdAt: '2026-08-12T12:00:00.000Z',
    })
    expect(first.nextCursor).toBeTruthy()
    expect(first.actions).toEqual([
      'delete_backup',
      'exec_command',
      'run_backup',
    ])

    const secondRes = await listAudit(
      request(`?limit=2&cursor=${encodeURIComponent(first.nextCursor!)}`)
    )
    const second = (await secondRes.json()) as AuditBody
    expect(second.entries.map((entry) => entry.id)).toEqual(['a-3', 'a-2'])
    expect(second.nextCursor).toBeTruthy()

    const thirdRes = await listAudit(
      request(`?limit=2&cursor=${encodeURIComponent(second.nextCursor!)}`)
    )
    const third = (await thirdRes.json()) as AuditBody
    expect(third.entries.map((entry) => entry.id)).toEqual(['a-1'])
    expect(third.nextCursor).toBeNull()
  })

  test('filters by action and tokenId (and combines them)', async () => {
    const byActionRes = await listAudit(request('?action=run_backup'))
    const byAction = (await byActionRes.json()) as AuditBody
    expect(byAction.entries.map((entry) => entry.id)).toEqual([
      'a-5',
      'a-4',
      'a-1',
    ])
    expect(byAction.actions).toEqual([
      'delete_backup',
      'exec_command',
      'run_backup',
    ])

    const byTokenRes = await listAudit(request('?tokenId=tok-1'))
    const byToken = (await byTokenRes.json()) as AuditBody
    expect(byToken.entries.map((entry) => entry.id)).toEqual(['a-4', 'a-1'])

    const bothRes = await listAudit(
      request('?action=run_backup&tokenId=tok-2')
    )
    const both = (await bothRes.json()) as AuditBody
    expect(both.entries.map((entry) => entry.id)).toEqual(['a-5'])
  })

  test('applies the cursor together with filters', async () => {
    const firstRes = await listAudit(request('?action=run_backup&limit=1'))
    const first = (await firstRes.json()) as AuditBody
    expect(first.entries.map((entry) => entry.id)).toEqual(['a-5'])
    expect(first.nextCursor).toBeTruthy()

    const nextRes = await listAudit(
      request(
        `?action=run_backup&limit=1&cursor=${encodeURIComponent(first.nextCursor!)}`
      )
    )
    const next = (await nextRes.json()) as AuditBody
    expect(next.entries.map((entry) => entry.id)).toEqual(['a-4'])
  })

  test('refuses Bearer API tokens with 403', async () => {
    const res = await listAudit(
      request('', { authorization: 'Bearer lb_test_token' })
    )
    expect(res.status).toBe(403)
    expect(await res.json()).toMatchObject({
      error: expect.stringContaining('browser session'),
    })
  })

  test('validates limit and cursor', async () => {
    for (const query of ['?limit=0', '?limit=201', '?limit=abc']) {
      const res = await listAudit(request(query))
      expect(res.status).toBe(400)
      expect(await res.json()).toMatchObject({ error: 'Validation error' })
    }

    const badCursor = await listAudit(request('?cursor=not-a-cursor'))
    expect(badCursor.status).toBe(400)
    expect(await badCursor.json()).toMatchObject({ error: 'Invalid cursor' })
  })
})
