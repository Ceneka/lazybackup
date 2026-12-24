import {
  getSshKeyInstallCommand,
  SshKeyCommandError,
  SshKeyNotFoundError,
} from '@/lib/ssh/key-service';
import { NextRequest, NextResponse } from 'next/server';

/**
 * GET /api/ssh-keys/:id/install-command
 * Re-derive the public key and return a paste-on-host authorized_keys install command.
 */
export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    return NextResponse.json(await getSshKeyInstallCommand(id));
  } catch (error) {
    console.error('Failed to build install command:', error);
    if (error instanceof SshKeyNotFoundError) {
      return NextResponse.json({ error: 'SSH key not found' }, { status: 404 });
    }
    if (error instanceof SshKeyCommandError) {
      return NextResponse.json(
        { error: error.message, ...(error.details ? { details: error.details } : {}) },
        { status: 400 }
      );
    }
    return NextResponse.json(
      { error: 'Failed to build install command' },
      { status: 500 }
    );
  }
}
