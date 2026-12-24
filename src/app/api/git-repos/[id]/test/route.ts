import { GitRepoNotFoundError, testGitRepoById } from '@/lib/git/repo-service';
import { NextRequest, NextResponse } from 'next/server';

// GET /api/git-repos/:id/test
export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const result = await testGitRepoById(id);
    return NextResponse.json(result);
  } catch (error) {
    console.error('Git repo test failed:', error);
    if (error instanceof GitRepoNotFoundError) {
      return NextResponse.json({ error: 'Git repository not found' }, { status: 404 });
    }
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Git connection failed' },
      { status: 400 }
    );
  }
}
