import { getNotificationChannel, parseChannelConfig } from '@/lib/notify/channels'
import { testChannelConfig } from '@/lib/notify/channel-test'
import { NextRequest, NextResponse } from 'next/server'

/** POST /api/settings/channels/:id/test — test a saved channel and return the real reason on failure. */
export async function POST(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  try {
    const row = await getNotificationChannel(id)
    if (!row) {
      return NextResponse.json({ error: 'Notification channel not found' }, { status: 404 })
    }
    const config = parseChannelConfig(row.type, row.config)
    if (!config) {
      return NextResponse.json({ error: 'Channel configuration is invalid' }, { status: 400 })
    }
    const result = await testChannelConfig({
      id,
      type: row.type,
      config: config as unknown as Record<string, unknown>,
    })
    if (!result.ok) {
      return NextResponse.json({ error: result.error }, { status: result.status })
    }
    return NextResponse.json({ success: true, message: 'Test notification sent' })
  } catch (error) {
    console.error('Channel test failed:', error)
    return NextResponse.json({ error: 'Failed to send test notification' }, { status: 500 })
  }
}
