import { redactS3ForAudience } from '@/lib/api/redact';
import { resolveAuth } from '@/lib/auth';
import { RemoteExecPermissionError } from '@/lib/auth/permissions';
import {
  createS3Profile,
  listS3Profiles,
  S3ProfileValidationError,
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

// GET /api/s3-profiles
export async function GET(request: NextRequest) {
  try {
    const via = await audience(request);
    const profiles = await listS3Profiles();
    return NextResponse.json(
      profiles.map((p) =>
        redactS3ForAudience(p as unknown as Record<string, unknown>, via)
      )
    );
  } catch (error) {
    console.error('Failed to fetch S3 profiles:', error);
    return NextResponse.json({ error: 'Failed to fetch S3 profiles' }, { status: 500 });
  }
}

// POST /api/s3-profiles
export async function POST(request: NextRequest) {
  try {
    const auth = await requestAuth(request);
    const body = await request.json();
    const newProfile = await createS3Profile(body, auth);
    return NextResponse.json(
      redactS3ForAudience(newProfile as unknown as Record<string, unknown>, auth.via),
      { status: 201 }
    );
  } catch (error) {
    console.error('Failed to create S3 profile:', error);
    if (error instanceof RemoteExecPermissionError) {
      return NextResponse.json({ error: error.message }, { status: 403 });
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
    return NextResponse.json({ error: 'Failed to create S3 profile' }, { status: 500 });
  }
}
