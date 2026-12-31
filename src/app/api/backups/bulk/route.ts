import { redactBackup } from '@/lib/api/redact';
import { resolveAuth } from '@/lib/auth';
import { BulkCreateError, createBackupConfigsBulk } from '@/lib/backup/bulk-create';
import { attachLastValidation } from '@/lib/backup/validate';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';

// POST /api/backups/bulk - create one ordinary backup per selected item
export async function POST(request: NextRequest) {
  try {
    const auth = await resolveAuth(
      request.headers.get('cookie'),
      request.headers.get('authorization')
    );
    if (!auth.authorized) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const body = await request.json();
    const created = await createBackupConfigsBulk(body, auth);
    return NextResponse.json(
      {
        created: created.map((config) =>
          config
            ? attachLastValidation(
                redactBackup(config as unknown as Record<string, unknown>) as Record<
                  string,
                  unknown
                >
              )
            : config
        ),
        count: created.length,
      },
      { status: 201 }
    );
  } catch (error) {
    console.error('Failed to create backup configurations in bulk:', error);

    if (error instanceof BulkCreateError) {
      return NextResponse.json(
        {
          error: error.message,
          ...(error.details !== undefined ? { details: error.details } : {}),
          ...(error.conflictingBackup
            ? { conflictingBackup: error.conflictingBackup }
            : {}),
        },
        { status: error.status }
      );
    }

    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { error: 'Validation error', details: error.issues },
        { status: 400 }
      );
    }

    return NextResponse.json(
      { error: 'Failed to create backup configurations' },
      { status: 500 }
    );
  }
}
