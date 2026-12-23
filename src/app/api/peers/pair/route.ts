import { completePairFromAcceptor, PAIRING_FAILED_MESSAGE } from '@/lib/peer/pairing';
import {
  CappedJsonError,
  PEER_PAIR_JSON_LIMIT,
  readCappedRequestJson,
} from '@/lib/net/capped-json';
import { clientKeyFromRequest } from '@/lib/auth/rate-limit';
import { consumeIpRateLimit } from '@/lib/net/ip-throttle';
import { peerPairSchema } from '@/lib/peer/schemas';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';

/**
 * POST /api/peers/pair — called by accepting bro / LazyBro (no session).
 * Authenticated by invite code + secret.
 */
export async function POST(request: NextRequest) {
  // Shared client key: honours AUTH_TRUST_PROXY instead of trusting
  // X-Forwarded-For unconditionally (callers could spoof it to bypass limits).
  if (!consumeIpRateLimit(`pair:${clientKeyFromRequest(request)}`)) {
    return NextResponse.json({ error: PAIRING_FAILED_MESSAGE }, { status: 429 });
  }

  try {
    const body = peerPairSchema.parse(
      await readCappedRequestJson(request, PEER_PAIR_JSON_LIMIT)
    );
    const result = await completePairFromAcceptor({
      code: body.code,
      secret: body.secret,
      acceptor: {
        peerId: body.acceptor.peerId,
        baseUrl: body.acceptor.baseUrl || '',
        mode: body.acceptor.mode,
        label: body.acceptor.label,
        inboundToken: body.acceptor.inboundToken,
        quotaBytes: body.acceptor.quotaBytes,
        clientId: body.acceptor.clientId,
      },
    });
    return NextResponse.json(result);
  } catch (error) {
    if (error instanceof CappedJsonError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    if (error instanceof z.ZodError) {
      const issue = error.issues[0];
      const field = issue?.path?.join('.') || 'request';
      return NextResponse.json(
        {
          error: `Invalid pairing request: ${field} ${issue?.message || 'is invalid'}`,
          details: error.issues,
        },
        { status: 400 }
      );
    }
    console.error('Peer pair failed:', error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : PAIRING_FAILED_MESSAGE },
      { status: 400 }
    );
  }
}
