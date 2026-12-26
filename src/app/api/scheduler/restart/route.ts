import { automationHold } from '@/lib/recovery/pause';
import { restartScheduler } from '@/lib/scheduler';
import { NextResponse } from 'next/server';

// POST /api/scheduler/restart - Restart the backup scheduler
export async function POST() {
  const hold = automationHold();
  if (hold) {
    return NextResponse.json({ error: `The scheduler was not started: ${hold}` }, { status: 409 });
  }
  try {
    await restartScheduler();
    return NextResponse.json({ success: true, message: 'Scheduler restarted successfully' });
  } catch (error) {
    console.error('Failed to restart scheduler:', error);
    return NextResponse.json(
      { error: 'Failed to restart scheduler' },
      { status: 500 }
    );
  }
}
