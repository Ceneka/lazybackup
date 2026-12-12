import { isAuthorized } from '@/lib/auth';
import { db } from '@/lib/db';
import { backupConfigs, backupHistory } from '@/lib/db/schema';
import { suggestQuota, versionsKeptFor } from '@/lib/peer/suggest-quota';
import { desc, eq } from 'drizzle-orm';
import { NextRequest, NextResponse } from 'next/server';

/** GET /api/peers/suggested-quota — quota hint for the invite wizard (session or bearer). */
export async function GET(request: NextRequest) {
  const ok = await isAuthorized(
    request.headers.get('cookie'),
    request.headers.get('authorization')
  );
  if (!ok) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  try {
    const configs = await db
      .select({
        id: backupConfigs.id,
        enabled: backupConfigs.enabled,
        enableVersioning: backupConfigs.enableVersioning,
        versionsToKeep: backupConfigs.versionsToKeep,
        versionRetentionMode: backupConfigs.versionRetentionMode,
        gfsKeepDaily: backupConfigs.gfsKeepDaily,
        gfsKeepWeekly: backupConfigs.gfsKeepWeekly,
        gfsKeepMonthly: backupConfigs.gfsKeepMonthly,
      })
      .from(backupConfigs)
      .where(eq(backupConfigs.enabled, true));

    // Newest successful run first; the first row seen per config is its latest.
    const successes = await db
      .select({
        configId: backupHistory.configId,
        totalSize: backupHistory.totalSize,
      })
      .from(backupHistory)
      .where(eq(backupHistory.status, 'success'))
      .orderBy(desc(backupHistory.startTime));

    const latestByConfig = new Map<string, number | null>();
    for (const row of successes) {
      if (!latestByConfig.has(row.configId)) {
        latestByConfig.set(row.configId, row.totalSize ?? null);
      }
    }

    const result = suggestQuota(
      configs.map((config) => ({
        enabled: config.enabled,
        latestSuccessBytes: latestByConfig.has(config.id)
          ? latestByConfig.get(config.id) ?? 0
          : null,
        versionsKept: versionsKeptFor(config),
      }))
    );
    return NextResponse.json(result);
  } catch (error) {
    console.error('Failed to compute suggested quota:', error);
    return NextResponse.json({ error: 'Failed to compute suggested quota' }, { status: 500 });
  }
}
