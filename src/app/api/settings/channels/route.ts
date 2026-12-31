import { isBearerAudience } from '@/lib/api/redact'
import { resolveAuth } from '@/lib/auth'
import {
  NotificationChannelValidationError,
  createNotificationChannel,
  listNotificationChannels,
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

/** GET /api/settings/channels — extra notification targets (secrets redacted for Bearer callers). */
export async function GET(request: NextRequest) {
  try {
    const redactWebhookSecrets = await webhookSecretsRedacted(request)
    return NextResponse.json(
      await listNotificationChannels({ redactWebhookSecrets })
    )
  } catch (error) {
    console.error('Failed to list notification channels:', error)
    return NextResponse.json({ error: 'Failed to list notification channels' }, { status: 500 })
  }
}

/** POST /api/settings/channels — create a webhook or email channel. */
export async function POST(request: NextRequest) {
  try {
    const body = await request.json()
    const channel = await createNotificationChannel(body, {
      redactWebhookSecrets: await webhookSecretsRedacted(request),
    })
    return NextResponse.json(channel, { status: 201 })
  } catch (error) {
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
    console.error('Failed to create notification channel:', error)
    return NextResponse.json({ error: 'Failed to create notification channel' }, { status: 500 })
  }
}
