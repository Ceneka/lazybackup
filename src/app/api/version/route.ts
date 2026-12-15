import { isSessionAuthorized } from '@/lib/auth'
import { getAppUpdateInfo, refreshAppUpdateInfo } from '@/lib/version/check-update'
import { NextRequest, NextResponse } from 'next/server'

/** Cookie session only — do not fold into GET /api/settings (Bearer can read that). */
async function requireSession(request: NextRequest) {
  const ok = await isSessionAuthorized(request.headers.get('cookie'))
  if (!ok) {
    return NextResponse.json(
      { error: 'Session required to check for updates' },
      { status: 401 }
    )
  }
  return null
}

/**
 * GET /api/version — running version vs latest GitHub release + affecting
 * security advisories (cached ~24h). `?refresh=1` forces a re-check, but at
 * most once every 60 s.
 */
export async function GET(request: NextRequest) {
  const denied = await requireSession(request)
  if (denied) return denied

  try {
    const refresh = request.nextUrl.searchParams.get('refresh') === '1'
    const info = refresh ? await refreshAppUpdateInfo() : await getAppUpdateInfo()
    return NextResponse.json(info, {
      headers: { 'Cache-Control': 'no-store' },
    })
  } catch (error) {
    console.error('Failed to check app version:', error)
    const { APP_VERSION } = await import('@/lib/app-version')
    return NextResponse.json({
      current: APP_VERSION,
      latest: null,
      htmlUrl: null,
      updateAvailable: false,
      status: 'unknown',
      checkedAt: new Date().toISOString(),
      advisories: [],
    })
  }
}
