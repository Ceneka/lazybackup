import { resolveAuth } from '@/lib/auth';
import { RemoteExecPermissionError } from '@/lib/auth/permissions';
import { testAdHocS3Profile } from '@/lib/s3/profile-service';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';

// POST /api/s3-profiles/test — probe credentials without persisting
export async function POST(request: NextRequest) {
  try {
    const auth = await resolveAuth(
      request.headers.get('cookie'),
      request.headers.get('authorization')
    );
    const body = await request.json();
    const result = await testAdHocS3Profile(body, auth);
    return NextResponse.json(result);
  } catch (error) {
    console.error('S3 connection test failed:', error);
    if (error instanceof RemoteExecPermissionError) {
      return NextResponse.json({ error: error.message }, { status: 403 });
    }
    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { error: 'Validation error', details: error.issues },
        { status: 400 }
      );
    }
    return NextResponse.json(
      {
        error: error instanceof Error ? error.message : 'S3 connection failed',
      },
      { status: 400 }
    );
  }
}
