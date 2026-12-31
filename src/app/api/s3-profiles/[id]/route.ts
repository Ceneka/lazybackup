import { redactS3ForAudience } from '@/lib/api/redact';
import { resolveAuth } from '@/lib/auth';
import { RemoteExecPermissionError } from '@/lib/auth/permissions';
import {
  deleteS3Profile,
  getS3ProfileDetail,
  S3ProfileInUseError,
  S3ProfileNotFoundError,
  S3ProfileValidationError,
  updateS3Profile,
} from '@/lib/s3/profile-service';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';

/** 400 with a field path the form can highlight (same shape as Zod issues). */
function fieldError(issues: Array<{ path: string[]; message: string }>) {
  return NextResponse.json(
    { error: issues[0]!.message, details: issues },
    { status: 400 }
  );
}

async function requestAuth(request: NextRequest) {
  return resolveAuth(
    request.headers.get('cookie'),
    request.headers.get('authorization')
  );
}

async function audience(request: NextRequest) {
  const auth = await requestAuth(request);
  return auth.via;
}

// GET /api/s3-profiles/:id
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const via = await audience(request);
    const { profile, usedByBackups } = await getS3ProfileDetail(id);
    return NextResponse.json({
      ...redactS3ForAudience(profile as unknown as Record<string, unknown>, via),
      usedByBackups,
    });
  } catch (error) {
    console.error('Failed to fetch S3 profile:', error);
    if (error instanceof S3ProfileNotFoundError) {
      return NextResponse.json({ error: 'S3 profile not found' }, { status: 404 });
    }
    return NextResponse.json({ error: 'Failed to fetch S3 profile' }, { status: 500 });
  }
}

// PUT /api/s3-profiles/:id
export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const auth = await requestAuth(request);
    const body = await request.json();
    const updated = await updateS3Profile(id, body, auth);
    return NextResponse.json(
      updated
        ? redactS3ForAudience(
            updated as unknown as Record<string, unknown>,
            auth.via
          )
        : updated
    );
  } catch (error) {
    console.error('Failed to update S3 profile:', error);
    if (error instanceof RemoteExecPermissionError) {
      return NextResponse.json({ error: error.message }, { status: 403 });
    }
    if (error instanceof S3ProfileNotFoundError) {
      return NextResponse.json({ error: 'S3 profile not found' }, { status: 404 });
    }
    if (error instanceof S3ProfileValidationError) {
      return fieldError(error.issues);
    }
    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { error: 'Validation error', details: error.issues },
        { status: 400 }
      );
    }
    return NextResponse.json({ error: 'Failed to update S3 profile' }, { status: 500 });
  }
}

// DELETE /api/s3-profiles/:id
export async function DELETE(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    await deleteS3Profile(id);
    return NextResponse.json({ success: true });
  } catch (error) {
    console.error('Failed to delete S3 profile:', error);
    if (error instanceof S3ProfileNotFoundError) {
      return NextResponse.json({ error: 'S3 profile not found' }, { status: 404 });
    }
    if (error instanceof S3ProfileInUseError) {
      return NextResponse.json(
        {
          error: 'S3 profile is used by backups',
          backups: error.backups,
        },
        { status: 409 }
      );
    }
    return NextResponse.json({ error: 'Failed to delete S3 profile' }, { status: 500 });
  }
}
