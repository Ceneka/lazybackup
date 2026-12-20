/**
 * Reopenable restore input: either a file on this host (today's staged flow)
 * or a stream factory over a deduplicated artifact's chunk store.
 *
 * Restores must never touch the target before one complete verification pass
 * succeeded. With a file the existing checks read the file; with a stream the
 * verification pass opens the input once and reads it to the end (which also
 * runs the chunk store's final size/content check), and the load/extract
 * opens it again. Each `open()` is an independent pass.
 */
import { createReadStream } from 'fs';
import { PassThrough, Readable, Writable } from 'stream';
import { pipeline } from 'stream/promises';
import { createGunzip } from 'zlib';

export type RestoreArtifactFileInput = { kind: 'file'; path: string };

export type RestoreArtifactStreamInput = {
  kind: 'stream';
  /** Human label (archive name) for logs and error messages. */
  label: string;
  /** One pass over the artifact bytes (a fresh stream each call). */
  open: (signal?: AbortSignal) => Readable;
  /**
   * Plaintext size after gunzip, when the stream carries the plain `.gz`.
   * Single-pass consumers (SQLite) use it as a commit gate: the materialize
   * stream holds its last chunk back until every check passed, so any failure
   * delivers fewer raw bytes than this.
   */
  rawSize?: number | null;
  /** Exact byte length of one pass when known. */
  size?: number | null;
};

export type RestoreArtifactInput = RestoreArtifactFileInput | RestoreArtifactStreamInput;

export function fileRestoreInput(filePath: string): RestoreArtifactFileInput {
  return { kind: 'file', path: filePath };
}

export function restoreInputLabel(input: RestoreArtifactInput): string {
  return input.kind === 'file' ? input.path : input.label;
}

/** Open one pass over the input (file read stream or a new chunk-store pass). */
export function openRestoreInput(
  input: RestoreArtifactInput,
  signal?: AbortSignal
): Readable {
  if (input.kind === 'file') return createReadStream(input.path);
  return input.open(signal);
}

function discardSink(): Writable {
  return new Writable({
    write(_chunk, _encoding, callback) {
      callback();
    },
  });
}

/**
 * Full streaming gunzip of one pass (concatenated gzip members accepted). The
 * pass is read to the end, so a stream input's own integrity checks run too.
 */
export async function verifyGzipRestoreInput(
  input: RestoreArtifactInput,
  signal?: AbortSignal
): Promise<void> {
  signal?.throwIfAborted();
  const source = openRestoreInput(input, signal);
  await pipeline(source, createGunzip(), discardSink(), ...(signal ? [{ signal }] : []));
}

/**
 * Wrap an async stream factory as a Readable usable synchronously (e.g. an
 * on-the-fly age encryption that needs an await to start). Destroying the
 * wrapper destroys the inner stream; inner errors error the wrapper.
 */
export function lazyReadable(factory: () => Promise<Readable>): Readable {
  const output = new PassThrough();
  let inner: Readable | null = null;
  output.once('close', () => {
    if (inner && !inner.destroyed) inner.destroy();
  });
  factory().then(
    (stream) => {
      inner = stream;
      if (output.destroyed) {
        stream.destroy();
        return;
      }
      pipeline(stream, output).catch((error: unknown) => {
        if (!output.destroyed) {
          output.destroy(error instanceof Error ? error : new Error(String(error)));
        }
      });
    },
    (error: unknown) => {
      output.destroy(error instanceof Error ? error : new Error(String(error)));
    }
  );
  return output;
}

/**
 * Options for the stdin streaming helpers: a file path, or a fresh pass over a
 * stream input opened right before the command starts.
 */
export function restoreInputStreamOptions(
  input: RestoreArtifactInput,
  signal?: AbortSignal
): { inputPath: string } | { inputStream: Readable; inputLabel: string } {
  if (input.kind === 'file') return { inputPath: input.path };
  return { inputStream: input.open(signal), inputLabel: input.label };
}
