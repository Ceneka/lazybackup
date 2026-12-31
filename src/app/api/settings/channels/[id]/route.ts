import { isBearerAudience } from '@/lib/api/redact'
import { resolveAuth } from '@/lib/auth'
import {
  NotificationChannelNotFoundError,
  NotificationChannelValidationError,
  deleteNotificationChannel,
  getNotificationChannel,
  redactChannel,
  updateNotificationChannel,
} from '@/lib/notify/channels'
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'

async function webhookSecretsRedacted(request: NextRequest): Promise<boolean> {
  const auth = await resolveAuth(
    request.headers.get('cookie'),
    request.headers.get('authorization')
  ).catch(() => null)
  if (auth?.via) return isBearerAudience(auth.via)
  return /^Bearer\s+/i.test(request.headers.get('authorization') ?? '')
}

type Params = { params: Promise<{ id: string }> }

/** GET /api/settings/channels/:id */
export async function GET(request: NextRequest, { params }: Params) {
  const { id } = await params
  try {
    const row = await getNotificationChannel(id)
    if (!row) {
      return NextResponse.json({ error: 'Notification channel not found' }, { status: 404 })
    }
    return NextResponse.json(
      redactChannel(row, {
        redactWebhookSecrets: await webhookSecretsRedacted(request),
      })
    )
  } catch (error) {
    console.error('Failed to fetch notification channel:', error)
    return NextResponse.json({ error: 'Failed to fetch notification channel' }, { status: 500 })
  }
}

/** PUT /api/settings/channels/:id — partial merge; blank email password keeps the stored one. */
export async function PUT(request: NextRequest, { params }: Params) {
  const { id } = await params
  try {
    const body = await request.json()
    const channel = await updateNotificationChannel(id, body, {
      redactWebhookSecrets: await webhookSecretsRedacted(request),
    })
    return NextResponse.json(channel)
  } catch (error) {
    if (error instanceof NotificationChannelNotFoundError) {
      return NextResponse.json({ error: 'Notification channel not found' }, { status: 404 })
    }
    if (error instanceof NotificationChannelValidationError) {
      return NextResponse.json(
        { error: 'Validation error', details: error.issues },
        { status: 400 }
      )
    }
    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { error: 'Validation error', details: error.issues },
        { status: 400 }
      )
    }
    console.error('Failed to update notification channel:', error)
    return NextResponse.json({ error: 'Failed to update notification channel' }, { status: 500 })
  }
}

/** DELETE /api/settings/channels/:id */
export async function DELETE(_request: NextRequest, { params }: Params) {
  const { id } = await params
  try {
    const deleted = await deleteNotificationChannel(id)
    if (!deleted) {
      return NextResponse.json({ error: 'Notification channel not found' }, { status: 404 })
    }
    return NextResponse.json({ success: true })
  } catch (error) {
    console.error('Failed to delete notification channel:', error)
    return NextResponse.json({ error: 'Failed to delete notification channel' }, { status: 500 })
  }
}
