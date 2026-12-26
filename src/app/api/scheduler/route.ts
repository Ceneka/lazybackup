import { getSchedulerStatus } from '@/lib/recovery/pause';
import { NextResponse } from 'next/server';

export const revalidate = 0;

/** GET /api/scheduler — whether this instance runs backups by itself. */
export async function GET() {
  return NextResponse.json(getSchedulerStatus());
}
