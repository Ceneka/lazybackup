import { isAuthorized } from '@/lib/auth'
import { gatherMetrics } from '@/lib/metrics/gather'
import {
  METRICS_CONTENT_TYPE,
  renderPrometheusMetrics,
} from '@/lib/metrics/prometheus'
import { NextRequest, NextResponse } from 'next/server'

/** GET /api/metrics — Prometheus scrape endpoint (session or API token). */
export async function GET(request: NextRequest) {
  const ok = await isAuthorized(
    request.headers.get('cookie'),
    request.headers.get('authorization')
  )
  if (!ok) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  try {
    const snapshot = await gatherMetrics()
    return new NextResponse(renderPrometheusMetrics(snapshot), {
      headers: {
        'Content-Type': METRICS_CONTENT_TYPE,
        'Cache-Control': 'no-store',
      },
    })
  } catch (error) {
    console.error('Failed to build metrics:', error)
    return NextResponse.json({ error: 'Failed to load metrics' }, { status: 500 })
  }
}
