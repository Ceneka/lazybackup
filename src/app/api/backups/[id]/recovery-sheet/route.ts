import { isSessionAuthorized } from '@/lib/auth';
import { db } from '@/lib/db';
import { backupConfigs } from '@/lib/db/schema';
import {
  buildRecoverySheet,
  recoverySheetFileName,
} from '@/lib/recovery/sheet';
import { eq } from 'drizzle-orm';
import { NextRequest, NextResponse } from 'next/server';

export const revalidate = 0;

/** Browser session only: the sheet includes instance environment settings. */
async function requireSession(request: NextRequest) {
  const ok = await isSessionAuthorized(request.headers.get('cookie'));
  if (!ok) {
    return NextResponse.json(
      { error: 'Session required to download a recovery sheet' },
      { status: 401 }
    );
  }
  return null;
}

/**
 * GET /api/backups/:id/recovery-sheet — plain-text download listing what is
 * needed to recover this LazyBackup instance from its instance archive.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const denied = await requireSession(request);
  if (denied) return denied;
  const { id } = await params;
  try {
    const config = await db.query.backupConfigs.findFirst({
      where: eq(backupConfigs.id, id),
      with: {
        destinationServer: true,
        destinationS3Profile: true,
        destinationPeer: true,
      },
    });
    if (!config) {
      return NextResponse.json({ error: 'Backup configuration not found' }, { status: 404 });
    }
    if (config.sourceType !== 'lazybackup_instance') {
      return NextResponse.json(
        { error: 'Recovery sheets are only for LazyBackup instance backups.' },
        { status: 400 }
      );
    }
    const text = buildRecoverySheet({
      backupName: config.name,
      destinationKind: config.destinationKind,
      destinationPath: config.destinationPath,
      enableVersioning: config.enableVersioning,
      passphraseWrapped: Boolean(config.instanceBackupPassphrase?.trim()),
      destinationS3Profile: config.destinationS3Profile
        ? {
            endpoint: config.destinationS3Profile.endpoint,
            bucket: config.destinationS3Profile.bucket,
            region: config.destinationS3Profile.region,
          }
        : null,
      destinationServer: config.destinationServer
        ? {
            host: config.destinationServer.host,
            port: config.destinationServer.port,
            username: config.destinationServer.username,
          }
        : null,
      destinationPeer: config.destinationPeer ? { name: config.destinationPeer.name } : null,
      env: process.env,
    });
    const filename = recoverySheetFileName(config.name);
    return new NextResponse(text, {
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Disposition': `attachment; filename="${filename}"`,
        'Cache-Control': 'no-store',
      },
    });
  } catch (error) {
    console.error('Failed to build recovery sheet:', error);
    return NextResponse.json({ error: 'Failed to build recovery sheet' }, { status: 500 });
  }
}
