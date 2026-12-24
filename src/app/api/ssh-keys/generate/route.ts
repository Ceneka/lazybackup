import { generateSshKey } from '@/lib/ssh/key-service';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';

/** POST /api/ssh-keys/generate — create an Ed25519 key and return a paste-on-host install command. */
export async function POST(request: NextRequest) {
  try {
    const body = await request.json().catch(() => ({}));
    const generated = await generateSshKey(body);
    return NextResponse.json(generated, { status: 201 });
  } catch (error) {
    console.error('Failed to generate SSH key:', error);

    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { error: 'Validation error', details: error.issues },
        { status: 400 }
      );
    }

    return NextResponse.json(
      { error: 'Failed to generate SSH key' },
      { status: 500 }
    );
  }
}
