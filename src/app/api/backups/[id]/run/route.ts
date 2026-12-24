import { startBackup } from '@/lib/backup';
import {
  LinkedCopyRunningError,
  isBackupStartConflictError,
} from '@/lib/backup/concurrent-run';
import { LinkedCopyStartError } from '@/lib/backup/linked-copy-runner';
import { db } from '@/lib/db';
import { backupConfigs } from '@/lib/db/schema';
import { eq } from 'drizzle-orm';
import { NextRequest, NextResponse } from 'next/server';

// POST /api/backups/:id/run - Run a backup manually
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;

    const existing = await db.query.backupConfigs.findFirst({
      where: eq(backupConfigs.id, id),
      columns: { id: true },
    });
    if (!existing) {
      return NextResponse.json(
        { error: 'Backup configuration not found' },
        { status: 404 }
      );
    }

    // One entry point: normal runs and linked copies (parent's latest artifact)
    // share the same start locks and 409 semantics.
    const historyId = await startBackup(id);

    return NextResponse.json({
      success: true,
      message: 'Backup started successfully',
      historyId,
    });
  } catch (error) {
    // The parent is waiting on a running copy: no history to "attach" to.
    if (error instanceof LinkedCopyRunningError) {
      return NextResponse.json({ error: error.message }, { status: 409 });
    }
    if (isBackupStartConflictError(error)) {
      return NextResponse.json(
        { error: error.message, historyId: error.historyId },
        { status: 409 }
      );
    }
    if (error instanceof LinkedCopyStartError) {
      return NextResponse.json(
        { error: error.message },
        { status: error.status }
      );
    }
    console.error('Failed to run backup:', error);
    return NextResponse.json(
      {
        error: 'Failed to run backup',
        details: error instanceof Error ? error.message : 'Unknown error',
      },
      { status: 500 }
    );
  }
}
