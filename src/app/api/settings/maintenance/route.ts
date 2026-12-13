import { runMaintenancePass } from '@/lib/maintenance/history-janitor';
import { NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';

/**
 * POST /api/settings/maintenance — run one history-maintenance pass now
 * (Settings → General → Maintenance). Session or write-scoped API token;
 * read-only tokens are refused by the middleware like any other mutation.
 */
export async function POST() {
  try {
    const result = await runMaintenancePass();
    return NextResponse.json(result);
  } catch (error) {
    console.error('Maintenance pass failed:', error);
    return NextResponse.json(
      { error: 'Maintenance pass failed' },
      { status: 500 }
    );
  }
}
