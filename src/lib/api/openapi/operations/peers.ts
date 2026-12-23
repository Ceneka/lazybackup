import { z } from 'zod'
import type { ApiOperation } from '../types'
import {
  peerAdminPostSchema,
  peerAgentAckSchema,
  peerAgentCheckSchema,
  peerAgentInventorySchema,
  peerAgentPingSchema,
  peerPairSchema,
  peerRecallSchema,
  peerStoreCheckSchema,
  peerStoreDeleteSchema,
  peerTailscalePostSchema,
} from '@/lib/peer/schemas'

const BRO_SPACE_NONE =
  'Bro Space pairing and mailbox administration is browser-session only; MCP tools do not manage peers or invites.'
const PEER_TRANSPORT_NONE =
  'Peer bearer transport endpoint: MCP tools do not act as a Bro Space peer (the friendly app or another LazyBackup calls this).'

export const peerOperations: ApiOperation[] = [
  {
    method: 'GET',
    path: '/api/peers',
    tag: 'Bro Space',
    summary: 'List peers, invites and instance URL',
    description:
      'Browser session only. Returns peers with quota in GB and `storedBy` (LazyBro backups stored here), removed friends pending purge, invites and the saved instance base URL.',
    access: 'session',
    responses: {
      200: {
        description:
          '`{ instanceBaseUrl, peers: [{ ...PeerPublic, quotaGb, storedBy }], removedPeers, invites }`',
      },
      401: { description: 'Session required to manage Bro Space' },
      500: { description: 'Failed to list peers' },
    },
    mcp: { none: BRO_SPACE_NONE },
  },
  {
    method: 'POST',
    path: '/api/peers',
    tag: 'Bro Space',
    summary: 'Manage Bro Space pairing and peer settings',
    description:
      'Browser session only. Discriminated by `action`. `recoveryKit` needs a locked session plus fresh step-up; `purgePeer` and `purgeStoredBackups` additionally refuse Bearer tokens with 403.',
    access: 'session',
    body: peerAdminPostSchema,
    example: { action: 'createInvite', label: 'bro', quotaGb: 50 },
    responses: {
      200: {
        description:
          'Action result: `{ instanceBaseUrl }`, `{ success: true }`, `{ peer }`, `{ ok: true }`, `{ purged, freedBytes|usedBytes }`, `{ purged: true }` or sync result `{ ok, note }`',
      },
      201: {
        description:
          'Invite created `{ inviteCode, expiresAt, quotaGb }` or accepted peer row',
      },
      400: { description: 'Validation error or peer action failed' },
      401: { description: 'Session required, lock required or step-up failed' },
      403: { description: 'Purge action used a Bearer token or step-up refused' },
      404: { description: 'Peer, invite or removed friend not found' },
      429: { description: 'Rate limited step-up' },
    },
    mcp: { none: BRO_SPACE_NONE },
  },
  {
    method: 'GET',
    path: '/api/peers/addresses',
    tag: 'Bro Space',
    summary: 'Detect candidate instance addresses',
    description:
      'Browser session only. Returns reachable base-URL candidates for the invite wizard (saved URL, Tailscale, request origin, LAN IPv4s) with reachability classes. Never dials the internet.',
    access: 'session',
    responses: {
      200: {
        description:
          '`{ instanceBaseUrl, allowPrivatePeerUrls, candidates, port, tailscale: { available, cliAvailable, suggestedBaseUrl } }`',
      },
      401: { description: 'Session required to manage Bro Space' },
      500: { description: 'Failed to detect addresses' },
    },
    mcp: { none: BRO_SPACE_NONE },
  },
  {
    method: 'GET',
    path: '/api/peers/inventory',
    tag: 'Bro Space',
    summary: 'Friend inventory of our objects',
    description:
      'Browser session only. What the friend last reported holding for us, with request/report timestamps and pending flag.',
    access: 'session',
    query: {
      peerId: { description: 'Peer id', schema: z.string().min(1), required: true },
    },
    responses: {
      200: { description: '`{ requestedAt, reportedAt, pending, objects: [{ key, size, mtime }] }`' },
      400: { description: '`peerId` is required' },
      401: { description: 'Session required to manage Bro Space' },
      404: { description: 'Peer not found' },
    },
    mcp: { none: BRO_SPACE_NONE },
  },
  {
    method: 'POST',
    path: '/api/peers/pair',
    tag: 'Bro Space',
    summary: 'Complete a peer pairing (public)',
    description:
      'Public, authenticated by the invite `code` + `secret`. Called by the accepting LazyBackup or LazyBro (no session). Rate limited per client.',
    access: 'public',
    body: peerPairSchema,
    responses: {
      200: { description: 'Pairing result with the accepted peer details (inviter side)' },
      400: { description: 'Invalid pairing request or pairing failed' },
      413: { description: 'JSON body exceeds the 64 KiB limit' },
      429: { description: 'Too many pairing attempts' },
    },
    mcp: { none: BRO_SPACE_NONE },
  },
  {
    method: 'POST',
    path: '/api/peers/recall',
    tag: 'Bro Space',
    summary: 'Recall an object from a friend',
    description:
      'Browser session only. Creates a recall and waits up to `waitMs` (default 15 min, max 1 h); answers 202 while still waiting. If the object is still in local staging it answers `{ status: "staged" }`.',
    access: 'session',
    body: peerRecallSchema,
    responses: {
      200: {
        description:
          '`{ status: "staged", message, peerId, objectKey }` or `{ status: "ready", recallId, localPath, tempDir }`',
      },
      202: { description: '`{ status: "waiting", recallId, message, peerId, objectKey }`' },
      400: { description: 'Recall blocked/failed or validation error' },
      401: { description: 'Unauthorized' },
      404: { description: 'Peer not found or not active' },
      413: { description: 'JSON body exceeds the 64 KiB limit' },
      500: { description: 'Recall failed' },
    },
    mcp: { none: BRO_SPACE_NONE },
  },
  {
    method: 'GET',
    path: '/api/peers/suggested-quota',
    tag: 'Bro Space',
    summary: 'Suggested invite quota',
    description:
      'Quota hint for the invite wizard based on enabled backups\' latest successful sizes and retention. Allowed for Bearer read tokens.',
    access: 'read',
    responses: {
      200: { description: '`{ suggestedGb, basisBytes, configsCounted }`' },
      401: { description: 'Unauthorized' },
      500: { description: 'Failed to compute suggested quota' },
    },
    mcp: { none: BRO_SPACE_NONE },
  },
  {
    method: 'GET',
    path: '/api/peers/tailscale',
    tag: 'Bro Space',
    summary: 'Tailscale status',
    description: 'Browser session only. Detects Tailscale without bundling it and returns the saved instance base URL.',
    access: 'session',
    responses: {
      200: { description: 'Tailscale status (`available`, `cliAvailable`, `suggestedBaseUrl`, …) plus `instanceBaseUrl`' },
      401: { description: 'Session required to manage Tailscale helpers' },
      500: { description: 'Failed to read Tailscale' },
    },
    mcp: { none: BRO_SPACE_NONE },
  },
  {
    method: 'POST',
    path: '/api/peers/tailscale',
    tag: 'Bro Space',
    summary: 'Use Tailscale URL or join with an auth key',
    description:
      'Browser session only. `useSuggestedUrl` saves the detected Tailscale URL; `join` runs Tailscale with the provided auth key and optionally saves the suggested URL.',
    access: 'session',
    body: peerTailscalePostSchema,
    responses: {
      200: { description: '`{ instanceBaseUrl, status }` or `{ ...result, instanceBaseUrl }`' },
      400: { description: 'Validation error, no Tailscale IP/DNS yet, or action failed' },
      401: { description: 'Session required to manage Tailscale helpers' },
    },
    mcp: { none: BRO_SPACE_NONE },
  },

  // --- Peer opaque store -----------------------------------------------------
  {
    method: 'GET',
    path: '/api/peers/store',
    tag: 'Bro Space',
    summary: 'List or download objects from the peer store',
    description:
      'Peer bearer (`lbpeer_…`) only; middleware is skipped for this path and the route authenticates the token. Without `key`: lists objects under `prefix` (optionally paged with `limit`/`cursor`). With `key`: streams that object as `application/octet-stream`.',
    access: 'peer',
    query: {
      prefix: { description: 'Key prefix filter (list mode)', schema: z.string() },
      limit: { description: 'Page size (list mode)', schema: z.number().int().positive() },
      cursor: { description: 'Opaque cursor from `nextCursor` (list mode)', schema: z.string() },
      key: { description: 'Object key to download (object mode)', schema: z.string() },
    },
    responses: {
      200: {
        description:
          'List mode (`application/json`): `{ peerId, quotaBytes, usedBytes, storeLimitBytes, acceptBackups, objects, nextCursor }`. Object mode (`?key=`): raw object bytes as `application/octet-stream`',
      },
      400: { description: 'Invalid key or listing error' },
      401: { description: 'Unauthorized peer' },
      404: { description: 'Object not found' },
    },
    mcp: { none: PEER_TRANSPORT_NONE },
  },
  {
    method: 'PUT',
    path: '/api/peers/store',
    tag: 'Bro Space',
    summary: 'Upload an object to the peer store',
    description:
      'Peer bearer only. Raw object body in `PUT ?key=…`. Honors `X-Lazybro-Create-Only: 1` (409 if the key exists) and `X-Lazybro-Sha256` (422 on mismatch, nothing stored). Refused with 403 while the owner paused backups. LazyBro peers may only write the `v1/f/…` and `v1/k/…` layout.',
    access: 'peer',
    query: {
      key: { description: 'Object key', schema: z.string(), required: true },
    },
    headers: {
      'x-lazybro-create-only': {
        description: 'Set to `1` to refuse overwriting an existing key (409)',
        schema: z.enum(['1']),
      },
      'x-lazybro-sha256': {
        description: 'Expected SHA-256 of the body (64 hex chars); mismatch is 422',
        schema: z.string(),
      },
    },
    bodyContentType: 'application/octet-stream',
    bodyRequired: true,
    responses: {
      200: { description: '`{ key, size, usedBytes, sha256 }`' },
      400: { description: 'Missing/invalid key or header, Content-Length mismatch or empty body' },
      401: { description: 'Unauthorized peer' },
      403: { description: 'Owner paused backups' },
      409: { description: 'Create-only key already exists' },
      413: { description: 'Quota/object limit exceeded or disk full' },
      422: { description: 'SHA-256 mismatch' },
      429: { description: 'Per-peer lock queue is full' },
    },
    mcp: { none: PEER_TRANSPORT_NONE },
  },
  {
    method: 'DELETE',
    path: '/api/peers/store',
    tag: 'Bro Space',
    summary: 'Delete an object from the peer store',
    description: 'Peer bearer only. Deletes `?key=…` and prunes empty folders.',
    access: 'peer',
    query: {
      key: { description: 'Object key', schema: z.string(), required: true },
    },
    responses: {
      200: { description: '`{ usedBytes }`' },
      400: { description: 'Missing key or invalid object key' },
      401: { description: 'Unauthorized peer' },
      429: { description: 'Per-peer lock queue is full' },
    },
    mcp: { none: PEER_TRANSPORT_NONE },
  },
  {
    method: 'POST',
    path: '/api/peers/store/delete',
    tag: 'Bro Space',
    summary: 'Batch delete peer store objects',
    description:
      'Peer bearer only. Idempotent batch delete of 1–500 keys; a bad key leaves the namespace untouched.',
    access: 'peer',
    body: peerStoreDeleteSchema,
    responses: {
      200: { description: '`{ deleted: number, usedBytes }`' },
      400: { description: 'Validation error or invalid object key' },
      401: { description: 'Unauthorized peer' },
      413: { description: 'JSON body exceeds the 512 KiB limit' },
      429: { description: 'Per-peer lock queue is full' },
    },
    mcp: { none: PEER_TRANSPORT_NONE },
  },
  {
    method: 'POST',
    path: '/api/peers/store/check',
    tag: 'Bro Space',
    summary: 'Check stored objects on disk (direct transport)',
    description:
      'Peer bearer only. Checks up to 100 keys in the caller\'s namespace; `hash: true` computes SHA-256 too. Synchronous, does not take the per-peer write lock.',
    access: 'peer',
    body: peerStoreCheckSchema,
    responses: {
      200: { description: '`{ results: [{ key, exists, size?, sha256?, error? }] }`' },
      400: { description: 'Invalid object key, JSON or validation error' },
      401: { description: 'Unauthorized peer' },
      413: { description: 'JSON body exceeds the 256 KiB limit' },
      500: { description: 'Check failed' },
    },
    mcp: { none: PEER_TRANSPORT_NONE },
  },

  // --- Peer mailbox agent ----------------------------------------------------
  {
    method: 'GET',
    path: '/api/peers/agent/ping',
    tag: 'Bro Space',
    summary: 'Peer presence and clock',
    description: 'Peer bearer only. Soft presence ping; returns server time, store status and rotation hints.',
    access: 'peer',
    responses: {
      200: {
        description:
          '`{ ok: true, peerId, serverTime, storeLimitBytes, acceptBackups, storedBytes, ...rotationHint }`',
      },
      401: { description: 'Unauthorized peer' },
    },
    mcp: { none: PEER_TRANSPORT_NONE },
  },
  {
    method: 'POST',
    path: '/api/peers/agent/ping',
    tag: 'Bro Space',
    summary: 'Peer status report',
    description:
      'Peer bearer only. Records the friend\'s usage/quota, pending work counts, last sync/error, app version and feature list (e.g. `["object-check"]`), then answers like GET ping.',
    access: 'peer',
    body: peerAgentPingSchema,
    responses: {
      200: {
        description:
          '`{ ok: true, peerId, serverTime, storeLimitBytes, acceptBackups, storedBytes, ...rotationHint }`',
      },
      400: { description: 'Validation error' },
      401: { description: 'Unauthorized peer' },
      413: { description: 'JSON body exceeds the 4 KiB limit' },
    },
    mcp: { none: PEER_TRANSPORT_NONE },
  },
  {
    method: 'GET',
    path: '/api/peers/agent/work',
    tag: 'Bro Space',
    summary: 'Pending mailbox work for the peer',
    description:
      'Peer bearer only. Lists staged pulls, open recalls, retention deletes, pending object checks, inventory request flag and store limits.',
    access: 'peer',
    responses: {
      200: {
        description:
          '`{ peerId, quotaBytes, usedBytes, stagedBytes, storeLimitBytes, acceptBackups, storedBytes, pulls, recalls, deletes, checks, recallChunkMaxBytes, inventory, serverTime, ...rotationHint }`',
      },
      401: { description: 'Unauthorized peer' },
    },
    mcp: { none: PEER_TRANSPORT_NONE },
  },
  {
    method: 'GET',
    path: '/api/peers/agent/pending',
    tag: 'Bro Space',
    summary: 'Download a staged object for the peer',
    description: 'Peer bearer only. Streams the staged body for `?key=…`.',
    access: 'peer',
    query: {
      key: { description: 'Staged object key', schema: z.string(), required: true },
    },
    responses: {
      200: { description: 'Raw staged object bytes', contentType: 'application/octet-stream' },
      400: { description: '`key` query parameter is required' },
      401: { description: 'Unauthorized peer' },
      404: { description: 'Object not found in staging' },
    },
    mcp: { none: PEER_TRANSPORT_NONE },
  },
  {
    method: 'POST',
    path: '/api/peers/agent/ack',
    tag: 'Bro Space',
    summary: 'Acknowledge a staged pull or retention delete',
    description:
      'Peer bearer only. A pull ACK (sha256/size matching the staged object) clears tracking rows and deletes staging; a delete ACK (`exists: false`, size 0/omitted) completes a pending delete. Mismatched receipts keep staging/delete pending (409).',
    access: 'peer',
    body: peerAgentAckSchema,
    responses: {
      200: {
        description:
          '`{ ok: true, verified: true, key, size, sha256 }` or `{ ok: true, verified: true, deleted: true, key }` (or `superseded: true` for a reclaimed delete)',
      },
      400: { description: 'Validation error or invalid object key' },
      401: { description: 'Unauthorized peer' },
      404: { description: 'Staged object or pending delete not found' },
      409: { description: 'Receipt size/sha256 mismatch or open recall delays delete' },
      413: { description: 'JSON body exceeds the 64 KiB limit' },
    },
    mcp: { none: PEER_TRANSPORT_NONE },
  },
  {
    method: 'POST',
    path: '/api/peers/agent/check',
    tag: 'Bro Space',
    summary: 'Report on-disk object check results',
    description:
      'Peer bearer only. Answers up to 500 pending object checks; ids not belonging to the peer or no longer pending are skipped. Finishes a waiting verification run once all its checks are answered.',
    access: 'peer',
    body: peerAgentCheckSchema,
    responses: {
      200: { description: '`{ ok: true, processed, completed: [verifyRunId] }`' },
      400: { description: 'Validation error, duplicate id, key mismatch or invalid JSON' },
      401: { description: 'Unauthorized peer' },
      413: { description: 'JSON body exceeds the 1 MiB limit' },
      500: { description: 'Check report failed' },
    },
    mcp: { none: PEER_TRANSPORT_NONE },
  },
  {
    method: 'POST',
    path: '/api/peers/agent/inventory',
    tag: 'Bro Space',
    summary: 'Report the objects the friend holds for us',
    description:
      'Peer bearer only. Replaces the previous inventory report (up to 20 000 objects).',
    access: 'peer',
    body: peerAgentInventorySchema,
    responses: {
      200: { description: '`{ ok: true, count }`' },
      400: { description: 'Validation error or invalid JSON' },
      401: { description: 'Unauthorized peer' },
      413: { description: 'JSON body exceeds the 4 MiB limit' },
      500: { description: 'Inventory report failed' },
    },
    mcp: { none: PEER_TRANSPORT_NONE },
  },
  {
    method: 'POST',
    path: '/api/peers/agent/disconnect',
    tag: 'Bro Space',
    summary: 'Friend disconnect notice',
    description:
      'Peer bearer only. Marks the friend revoked/disconnected and records the time. Bodyless.',
    access: 'peer',
    responses: {
      200: { description: '`{ ok: true, peerId, serverTime }`' },
      401: { description: 'Unauthorized peer' },
    },
    mcp: { none: PEER_TRANSPORT_NONE },
  },
  {
    method: 'PUT',
    path: '/api/peers/agent/recall/{id}',
    tag: 'Bro Space',
    summary: 'Upload recall ciphertext for an open recall',
    description:
      'Peer bearer only. Raw body upload; large artifacts can be sent in chunks with `?chunk=N&chunks=M&total=bytes` (each chunk ≤ the advertised max), a plain body is accepted too.',
    access: 'peer',
    params: { id: 'Recall id' },
    query: {
      chunk: { description: '0-based chunk index (chunked mode)', schema: z.number().int().min(0) },
      chunks: { description: 'Total chunk count (chunked mode)', schema: z.number().int().min(1) },
      total: { description: 'Total artifact bytes (chunked mode)', schema: z.number().int().min(0) },
    },
    bodyContentType: 'application/octet-stream',
    bodyRequired: true,
    responses: {
      200: { description: '`{ ok: true, recallId, size, sha256 }` or chunk acceptance result' },
      400: { description: 'Invalid chunk parameters or upload error' },
      401: { description: 'Unauthorized peer' },
      404: { description: 'Recall not found or belongs to another peer' },
      413: { description: 'Chunk exceeds the limit or upload exceeds quota' },
      429: { description: 'Per-peer lock queue is full' },
    },
    mcp: { none: PEER_TRANSPORT_NONE },
  },
]
