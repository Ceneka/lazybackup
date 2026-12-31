/**
 * In-memory S3 server for tests: put, get, head, list and multipart uploads.
 * Real HTTP, so the SDK's own size and key handling is exercised.
 */
import type { S3ProfileConfig } from '@/lib/s3';

export type FakeS3 = {
  objects: Map<string, Buffer>;
  /** `METHOD key` of every object request, in order. */
  requests: string[];
  /** Return a response to override one request (errors, side effects). */
  onRequest:
    | ((method: string, key: string, bodyBytes: number) => Response | void | Promise<Response | void>)
    | null;
  profile: S3ProfileConfig;
  stop: () => Promise<void>;
};

// The app's tsconfig has no Bun types (test files are excluded from it).
const { Bun } = globalThis as unknown as {
  Bun: {
    serve(options: {
      hostname: string;
      port: number;
      fetch(request: Request): Promise<Response>;
    }): { port: number; stop(force: boolean): Promise<void> };
  };
};

const escapeXml = (value: string) =>
  value.replace(/[&<>"\r\n]/g, (char) => `&#${char.charCodeAt(0)};`);

export function s3Error(status: number, code: string): Response {
  return new Response(`<?xml version="1.0"?><Error><Code>${code}</Code><Message>${code}</Message></Error>`, {
    status,
    headers: { 'content-type': 'application/xml' },
  });
}

/** Undo the `aws-chunked` framing the SDK uses for streamed bodies. */
function decodeAwsChunked(body: Buffer): Buffer {
  const parts: Buffer[] = [];
  let at = 0;
  for (;;) {
    const lineEnd = body.indexOf('\r\n', at);
    const size = parseInt(body.toString('latin1', at, lineEnd), 16);
    if (!size) return Buffer.concat(parts);
    parts.push(body.subarray(lineEnd + 2, lineEnd + 2 + size));
    at = lineEnd + 2 + size + 2;
  }
}

export function startFakeS3(bucket = 'test-bucket'): FakeS3 {
  const objects = new Map<string, Buffer>();
  const uploads = new Map<string, Map<number, Buffer>>();
  const xml = (body: string) =>
    new Response(`<?xml version="1.0" encoding="UTF-8"?>${body}`, {
      headers: { 'content-type': 'application/xml' },
    });

  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      // The raw path: URL parsing would resolve `..` in keys.
      const raw = request.url.slice(request.url.indexOf('/', 8));
      const [rawPath, query = ''] = raw.split('?');
      const params = new URLSearchParams(query);
      const slash = rawPath!.indexOf('/', 1);
      const key = slash === -1 ? '' : decodeURIComponent(rawPath!.slice(slash + 1));
      const method = request.method;

      if (method === 'GET' && !key) {
        const prefix = params.get('prefix') ?? '';
        const delimiter = params.get('delimiter');
        const max = Number(params.get('max-keys') ?? '1000');
        const contents: string[] = [];
        const folders = new Set<string>();
        for (const item of [...objects.keys()].filter((k) => k.startsWith(prefix)).sort()) {
          const cut = delimiter ? item.indexOf(delimiter, prefix.length) : -1;
          if (cut !== -1) folders.add(item.slice(0, cut + 1));
          else if (contents.length < max) {
            contents.push(
              `<Contents><Key>${escapeXml(item)}</Key><Size>${objects.get(item)!.length}</Size><LastModified>2024-01-01T00:00:00.000Z</LastModified><ETag>"x"</ETag></Contents>`
            );
          }
        }
        const common = [...folders]
          .map((item) => `<CommonPrefixes><Prefix>${escapeXml(item)}</Prefix></CommonPrefixes>`)
          .join('');
        return xml(
          `<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>${bucket}</Name><Prefix>${escapeXml(prefix)}</Prefix><KeyCount>${contents.length}</KeyCount><MaxKeys>${max}</MaxKeys><IsTruncated>false</IsTruncated>${contents.join('')}${common}</ListBucketResult>`
        );
      }

      const received = Buffer.from(await request.arrayBuffer());
      const body = request.headers.get('content-encoding')?.includes('aws-chunked')
        ? decodeAwsChunked(received)
        : received;
      fake.requests.push(`${method} ${key}`);
      const override = await fake.onRequest?.(method, key, body.length);
      if (override) return override;

      const uploadId = params.get('uploadId');
      if (method === 'POST' && params.has('uploads')) {
        const id = `u${uploads.size + 1}`;
        uploads.set(id, new Map());
        return xml(
          `<InitiateMultipartUploadResult><Bucket>${bucket}</Bucket><Key>${escapeXml(key)}</Key><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`
        );
      }
      if (method === 'PUT' && uploadId) {
        uploads.get(uploadId)!.set(Number(params.get('partNumber')), body);
        return new Response(null, { headers: { etag: '"part"' } });
      }
      if (method === 'POST' && uploadId) {
        const parts = [...uploads.get(uploadId)!].sort((a, b) => a[0] - b[0]);
        objects.set(key, Buffer.concat(parts.map(([, part]) => part)));
        return xml(
          `<CompleteMultipartUploadResult><Bucket>${bucket}</Bucket><Key>${escapeXml(key)}</Key><ETag>"x"</ETag></CompleteMultipartUploadResult>`
        );
      }
      if (method === 'PUT') {
        objects.set(key, body);
        return new Response(null, { headers: { etag: '"x"' } });
      }
      const stored = objects.get(key);
      if (method === 'DELETE') {
        objects.delete(key);
        return new Response(null, { status: 204 });
      }
      if (!stored) {
        return method === 'HEAD' ? new Response(null, { status: 404 }) : s3Error(404, 'NoSuchKey');
      }
      return new Response(method === 'HEAD' ? null : new Uint8Array(stored), {
        headers: { 'content-length': String(stored.length), etag: '"x"' },
      });
    },
  });

  // The fake listens on loopback, like a local MinIO. Loopback is only allowed
  // by the global env switch, not by the per-profile local-network checkbox.
  const previousAllowPrivate = process.env.ALLOW_PRIVATE_S3_ENDPOINTS;
  const changedAllowPrivate = previousAllowPrivate !== 'true';
  if (changedAllowPrivate) process.env.ALLOW_PRIVATE_S3_ENDPOINTS = 'true';

  const fake: FakeS3 = {
    objects,
    requests: [],
    onRequest: null,
    profile: {
      endpoint: `http://127.0.0.1:${server.port}`,
      region: 'us-east-1',
      bucket,
      accessKeyId: 'a',
      secretAccessKey: 'b',
      forcePathStyle: true,
      allowPrivateEndpoint: false,
    },
    stop: async () => {
      await server.stop(true);
      if (changedAllowPrivate) {
        if (previousAllowPrivate === undefined) delete process.env.ALLOW_PRIVATE_S3_ENDPOINTS;
        else process.env.ALLOW_PRIVATE_S3_ENDPOINTS = previousAllowPrivate;
      }
    },
  };
  return fake;
}
