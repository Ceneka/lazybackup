import { getHistoryStats } from '@/lib/backup/history-stats';
import { NextRequest, NextResponse } from 'next/server';

/**
 * GET /api/history/stats - Get statistics about backup history
 */
export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const chartData = searchParams.get('chartData') === 'true';
    return NextResponse.json(await getHistoryStats({ chartData }));
  } catch (error) {
    console.error('Error fetching backup statistics:', error);
    return NextResponse.json(
      { error: 'Failed to fetch backup statistics' },
      { status: 500 }
    );
  }
}
