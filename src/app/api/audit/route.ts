import { isSessionAuthorized } from '@/lib/auth'
import { db } from '@/lib/db'
import { auditLog } from '@/lib/db/schema'
import { and, desc, eq, lt, or, type SQL } from 'drizzle-orm'
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'

const DEFAULT_LIMIT = 50
const MAX_LIMIT = 200

const auditQuerySchema = z.object({
  cursor: z.string().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT),
  action: z.string().min(1).max(200).optional(),
  tokenId: z.string().min(1).max(200).optional(),
})

type AuditCursor = { createdAt: string; id: string }

function encodeCursor(row: { createdAt: Date; id: string }): string {
  return Buffer.from(
    JSON.stringify({ createdAt: row.createdAt.toISOString(), id: row.id }),
    'utf8'
  ).toString('base64url')
}

function decodeCursor(raw: string): AuditCursor | null {
  try {
    const parsed = JSON.parse(
      Buffer.from(raw, 'base64url').toString('utf8')
    ) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null
    }
    const { createdAt, id } = parsed as Record<string, unknown>
    if (typeof createdAt !== 'string' || typeof id !== 'string' || !id) {
      return null
    }
    const date = new Date(createdAt)
    if (Number.isNaN(date.getTime())) return null
    return { createdAt: date.toISOString(), id }
  } catch {
    return null
  }
}

/**
 * Session-only -- a Bearer API token is refused even though the audit log is
 * read-only, matching owner-only surfaces such as token management/purges.
 */
async function requireBrowserSession(request: NextRequest) {
  if (request.headers.get('authorization')) {
    return NextResponse.json(
      { error: 'The audit log needs a browser session, not an API token' },
      { status: 403 }
    )
  }
  const ok = await isSessionAuthorized(request.headers.get('cookie'))
  if (!ok) {
    return NextResponse.json(
      { error: 'Session required to view the audit log' },
      { status: 401 }
    )
  }
  return null
}

/**
 * GET /api/audit -- audit trail entries, newest first.
 *
 * Cursor pagination over (createdAt desc, id desc). Filters: `action`
 * (exact match), `tokenId`, `limit` 1-200 (default 50). `actions` is the full
 * distinct action list for the UI filter.
 */
export async function GET(request: NextRequest) {
  const denied = await requireBrowserSession(request)
  if (denied) return denied

  try {
    const searchParams = request.nextUrl.searchParams
    const parsed = auditQuerySchema.safeParse({
      cursor: searchParams.get('cursor') ?? undefined,
      limit: searchParams.get('limit') ?? undefined,
      action: searchParams.get('action') ?? undefined,
      tokenId: searchParams.get('tokenId') ?? undefined,
    })
    if (!parsed.success) {
      return NextResponse.json(
        { error: 'Validation error', details: parsed.error.issues },
        { status: 400 }
      )
    }

    let cursor: AuditCursor | null = null
    if (parsed.data.cursor) {
      cursor = decodeCursor(parsed.data.cursor)
      if (!cursor) {
        return NextResponse.json({ error: 'Invalid cursor' }, { status: 400 })
      }
    }

    const { limit, action, tokenId } = parsed.data
    const conditions: SQL[] = []
    if (action) conditions.push(eq(auditLog.action, action))
    if (tokenId) conditions.push(eq(auditLog.tokenId, tokenId))
    if (cursor) {
      const cursorDate = new Date(cursor.createdAt)
      const cursorCondition = or(
        lt(auditLog.createdAt, cursorDate),
        and(eq(auditLog.createdAt, cursorDate), lt(auditLog.id, cursor.id))
      )
      if (cursorCondition) conditions.push(cursorCondition)
    }

    const columns = {
      id: auditLog.id,
      tokenId: auditLog.tokenId,
      tokenName: auditLog.tokenName,
      action: auditLog.action,
      detail: auditLog.detail,
      ok: auditLog.ok,
      createdAt: auditLog.createdAt,
    }

    const [rows, actionRows] = await Promise.all([
      db
        .select(columns)
        .from(auditLog)
        .where(conditions.length > 0 ? and(...conditions) : undefined)
        .orderBy(desc(auditLog.createdAt), desc(auditLog.id))
        .limit(limit + 1),
      db
        .selectDistinct({ action: auditLog.action })
        .from(auditLog)
        .orderBy(auditLog.action),
    ])

    const hasMore = rows.length > limit
    const page = hasMore ? rows.slice(0, limit) : rows
    const last = page[page.length - 1]

    return NextResponse.json({
      entries: page.map((row) => ({
        id: row.id,
        tokenId: row.tokenId,
        tokenName: row.tokenName,
        action: row.action,
        detail: row.detail,
        ok: row.ok,
        createdAt: row.createdAt.toISOString(),
      })),
      nextCursor: hasMore && last ? encodeCursor(last) : null,
      actions: actionRows.map((row) => row.action),
    })
  } catch (error) {
    console.error('Failed to list audit log:', error)
    return NextResponse.json(
      { error: 'Failed to list audit log' },
      { status: 500 }
    )
  }
}
