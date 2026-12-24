import { successRate as calcSuccessRate } from '@/lib/backup/success-rate';
import { db } from '@/lib/db';
import { backupHistory } from '@/lib/db/schema';
import { sql } from 'drizzle-orm';

/** GET /api/history/stats payload (also MCP get_history_stats). */
export async function getHistoryStats(options?: { chartData?: boolean }) {
  const chartData = options?.chartData === true;

  const totalBackupsQuery = await db
    .select({ count: sql`count(*)` })
    .from(backupHistory);
  const totalBackups = Number(totalBackupsQuery[0]?.count || 0);

  const statusCountsQuery = await db
    .select({
      status: backupHistory.status,
      count: sql`count(*)`,
    })
    .from(backupHistory)
    .groupBy(backupHistory.status);

  const statusCounts = statusCountsQuery.reduce(
    (acc, { status, count }) => {
      acc[status] = Number(count);
      return acc;
    },
    { running: 0, success: 0, failed: 0 } as Record<string, number>
  );

  // Rate over finished runs only (running runs are neither success nor failure yet).
  const successRate = calcSuccessRate(
    statusCounts.success,
    statusCounts.success + statusCounts.failed
  );

  const avgSizeQuery = await db
    .select({
      avgSize: sql`avg(${backupHistory.totalSize})`,
    })
    .from(backupHistory)
    .where(sql`${backupHistory.totalSize} IS NOT NULL`);
  const avgSize = Math.round(Number(avgSizeQuery[0]?.avgSize || 0));

  const recentBackup = await db.query.backupHistory.findFirst({
    where: sql`${backupHistory.status} = 'success'`,
    orderBy: [sql`${backupHistory.endTime} DESC`],
    with: {
      backupConfig: { columns: { name: true } },
    },
  });

  let chartHistory = null;
  if (chartData) {
    const rows = await db.query.backupHistory.findMany({
      orderBy: [sql`${backupHistory.startTime} DESC`],
      limit: 10,
      columns: {
        id: true,
        status: true,
        startTime: true,
        endTime: true,
      },
    });
    chartHistory = rows.sort(
      (a, b) => new Date(a.startTime).getTime() - new Date(b.startTime).getTime()
    );
  }

  return {
    totalBackups,
    statusCounts,
    successRate,
    avgSize,
    recentBackup: recentBackup
      ? {
          id: recentBackup.id,
          configId: recentBackup.configId,
          configName: recentBackup.backupConfig?.name,
          startTime: recentBackup.startTime,
          endTime: recentBackup.endTime,
          fileCount: recentBackup.fileCount,
          totalSize: recentBackup.totalSize,
        }
      : null,
    chartHistory,
  };
}
