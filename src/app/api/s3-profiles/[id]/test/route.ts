import { S3ProfileNotFoundError, testStoredS3Profile } from '@/lib/s3/profile-service';
import { NextRequest, NextResponse } from 'next/server';

// GET /api/s3-profiles/:id/test
export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const result = await testStoredS3Profile(id);
    return NextResponse.json(result);
  } catch (error) {
    console.error('S3 profile test failed:', error);
    if (error instanceof S3ProfileNotFoundError) {
      return NextResponse.json({ error: 'S3 profile not found' }, { status: 404 });
    }
    return NextResponse.json(
      {
        error: error instanceof Error ? error.message : 'S3 connection failed',
      },
      { status: 400 }
    );
  }
}
