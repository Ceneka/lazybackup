import { previewRetention, retentionPolicyFromConfig } from '@/lib/backup/retention-preview';
import { retentionPolicySchema } from '@/lib/backup/schema';
import { toS3ProfileConfig } from '@/lib/backup/destination-prep';
import { db } from '@/lib/db';
import { backupConfigs } from '@/lib/db/schema';
import { eq } from 'drizzle-orm';
import { NextRequest, NextResponse } from 'next/server';

export const revalidate = 0;

const BOOLEAN_PARAMS = ['enableVersioning', 'enableFileRetention'] as const;
const NUMBER_PARAMS = [
  'versionsToKeep',
  'gfsKeepDaily',
  'gfsKeepWeekly',
  'gfsKeepMonthly',
  'retentionMaxAge',
  'retentionMinKeep',
] as const;
const ENUM_PARAMS = ['versionRetentionMode', 'retentionMaxAgeUnit'] as const;

function parseBooleanParam(
  value: string
): { ok: true; value: boolean } | { ok: false } {
  const normalized = value.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1') return { ok: true, value: true };
  if (normalized === 'false' || normalized === '0') return { ok: true, value: false };
  return { ok: false };
}

/**
 * GET /api/backups/:id/retention-preview
 *
 * Read-only: lists the destination with the same listing code retention uses
 * and returns which versions/files would be kept or deleted. Query parameters
 * overlay unsaved form values on the stored policy (validated with the same
 * rules as save), so the edit form can preview before saving.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;

  try {
    if (process.env.NEXT_RUNTIME && process.env.NEXT_RUNTIME !== 'nodejs') {
      return NextResponse.json(
        { error: 'Retention preview is only available in the Node.js runtime' },
        { status: 503 }
      );
    }

    const config = await db.query.backupConfigs.findFirst({
      where: eq(backupConfigs.id, id),
      with: {
        server: true,
        sourceS3Profile: true,
        destinationServer: true,
        destinationS3Profile: true,
        destinationPeer: true,
      },
    });

    if (!config) {
      return NextResponse.json(
        { error: 'Backup configuration not found' },
        { status: 404 }
      );
    }

    const overrides: Record<string, unknown> = {};
    for (const [key, raw] of request.nextUrl.searchParams) {
      if ((BOOLEAN_PARAMS as readonly string[]).includes(key)) {
        const parsed = parseBooleanParam(raw);
        if (!parsed.ok) {
          return NextResponse.json(
            {
              error: 'Invalid retention policy',
              details: [{ path: [key], message: 'Expected true or false' }],
            },
            { status: 400 }
          );
        }
        overrides[key] = parsed.value;
      } else if ((NUMBER_PARAMS as readonly string[]).includes(key)) {
        overrides[key] = raw.trim() === '' ? null : raw;
      } else if ((ENUM_PARAMS as readonly string[]).includes(key)) {
        overrides[key] = raw;
      }
    }

    const parsedPolicy = retentionPolicySchema.safeParse({
      ...retentionPolicyFromConfig(config),
      ...overrides,
    });
    if (!parsedPolicy.success) {
      return NextResponse.json(
        { error: 'Invalid retention policy', details: parsedPolicy.error.issues },
        { status: 400 }
      );
    }

    const preview = await previewRetention({
      ...config,
      ...parsedPolicy.data,
      destinationS3ProfileConfig: config.destinationS3Profile
        ? toS3ProfileConfig(config.destinationS3Profile)
        : null,
    });

    return NextResponse.json(preview);
  } catch (error) {
    console.error('Failed to preview retention:', error);
    return NextResponse.json(
      {
        error: 'Failed to preview retention',
        details: error instanceof Error ? error.message : 'Unknown error',
      },
      { status: 500 }
    );
  }
}
