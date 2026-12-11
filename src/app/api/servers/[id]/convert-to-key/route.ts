import { resolveAuth, writeAuditLog } from '@/lib/auth'
import {
  ConvertServerToKeyError,
  convertServerToKeyAuth,
} from '@/lib/ssh/convert-to-key'
import { NextRequest, NextResponse } from 'next/server'

export const runtime = 'nodejs'

// POST /api/servers/:id/convert-to-key — generate a vault key, install it on the
// server with the stored password, verify key login, and switch the server to key auth.
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params
  try {
    const auth = await resolveAuth(
      request.headers.get('cookie'),
      request.headers.get('authorization')
    )
    if (!auth.authorized) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }
    const actor = auth.apiToken
      ? { tokenId: auth.apiToken.id, tokenName: auth.apiToken.name }
      : auth.via === 'session'
        ? { tokenName: 'session' }
        : undefined

    try {
      const result = await convertServerToKeyAuth(id)
      await writeAuditLog(actor, 'convert_server_to_key', {
        detail: `${result.serverId}: ${result.fingerprint}`,
        ok: true,
      })
      return NextResponse.json(result)
    } catch (error) {
      await writeAuditLog(actor, 'convert_server_to_key', {
        detail: `${id}: ${error instanceof Error ? error.message : 'error'}`,
        ok: false,
      })
      throw error
    }
  } catch (error) {
    if (error instanceof ConvertServerToKeyError) {
      return NextResponse.json({ error: error.message }, { status: error.status })
    }
    console.error('Failed to switch server to SSH key auth:', error)
    const message =
      error instanceof Error ? error.message : 'Failed to switch server to SSH key auth'
    return NextResponse.json({ error: message }, { status: 500 })
  }
}
