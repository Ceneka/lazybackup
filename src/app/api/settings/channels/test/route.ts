import { notificationChannelTestSchema } from '@/lib/notify/channel-schema'
import { testChannelConfig } from '@/lib/notify/channel-test'
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'

/** POST /api/settings/channels/test — send a test for unsaved (or existing by id) channel config. */
export async function POST(request: NextRequest) {
  try {
    let raw: unknown
    try {
      raw = await request.json()
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body', details: [] }, { status: 400 })
    }
    const parsed = notificationChannelTestSchema.safeParse(raw)
    if (!parsed.success) {
      return NextResponse.json(
        { error: 'Validation error', details: parsed.error.issues },
        { status: 400 }
      )
    }
    const result = await testChannelConfig(parsed.data)
    if (!result.ok) {
      return NextResponse.json(
        {
          error: result.error,
          ...(result.issues ? { details: result.issues } : {}),
        },
        { status: result.status }
      )
    }
    return NextResponse.json({ success: true, message: 'Test notification sent' })
  } catch (error) {
    console.error('Channel test failed:', error)
    return NextResponse.json({ error: 'Failed to send test notification' }, { status: 500 })
  }
}
