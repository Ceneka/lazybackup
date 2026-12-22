/**
 * Stream a producer's gzip output (database dump, Docker volume tar) straight
 * into deduplicated landing, without staging the whole archive on disk.
 *
 * The producer writes into `sink`; the landing reads `output`. The producer's
 * pipeline ends `sink` as soon as stdout closes, before its exit status is
 * known, so `sink` never ends `output` by itself: `output` ends only once the
 * producer promise resolved (process exited 0, remote pipeline status ok,
 * archive self-test passed) and errors otherwise. `landChunkedArtifact` writes
 * its manifest only after the stream ended, so a failed producer never yields
 * a manifest.
 */
import { PassThrough, Writable, type Readable } from 'stream';
import type { LandChunkedArtifactStreamContext } from '@/lib/dedup';

/** Stream input handed to `landDedupArtifact` / `landChunkedArtifact`. */
export type DedupArchiveStreamInput = {
  open: (ctx: LandChunkedArtifactStreamContext) => Readable;
  /** gzip bytes the producer handed to the landing so far. */
  bytes: () => number;
};

/** Producer that writes the archive's gzip bytes into `sink` (never ends anything else). */
export type ArchiveStreamProducer<P> = (sink: Writable, signal: AbortSignal) => Promise<P>;

export type GatedArchiveStream = {
  /** Readable for the landing: ends only on `complete()`. */
  output: PassThrough;
  /** Writable for the producer: its `end()` does not end `output`. */
  sink: Writable;
  complete: () => void;
  fail: (error: Error) => void;
  bytes: () => number;
};

const STOPPED_READING = 'Deduplicated landing stopped reading the archive stream';

export function createGatedArchiveStream(): GatedArchiveStream {
  const output = new PassThrough();
  let bytes = 0;
  let pending: ((error?: Error | null) => void) | null = null;
  const release = (error?: Error) => {
    const callback = pending;
    pending = null;
    callback?.(error ?? null);
  };
  output.on('drain', () => release());
  output.on('close', () => release(new Error(STOPPED_READING)));
  // The landing reports its own failure; keep a destroyed output from throwing here.
  output.on('error', () => {});

  const sink = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      if (output.destroyed || output.writableEnded) {
        callback(new Error(STOPPED_READING));
        return;
      }
      bytes += chunk.length;
      if (output.write(chunk)) callback();
      else pending = callback;
    },
    final(callback) {
      // Completion is decided by complete()/fail(), not by stdout EOF.
      callback();
    },
  });

  return {
    output,
    sink,
    complete: () => {
      if (!output.destroyed && !output.writableEnded) output.end();
    },
    fail: (error: Error) => {
      if (!output.destroyed) output.destroy(error);
    },
    bytes: () => bytes,
  };
}

/**
 * Run `land` with a stream input fed by `produce`, then return both results.
 *
 * Error precedence: a producer that failed on its own (non-zero exit, failed
 * pipeline status, self-test) wins over the landing error it caused; when the
 * landing failed first (upload error, cancel), the producer is killed through
 * the landing's signal, awaited, and the landing error is reported.
 */
export async function landStreamedDedupArchive<P, T>(options: {
  produce: ArchiveStreamProducer<P>;
  land: (input: DedupArchiveStreamInput) => Promise<T>;
}): Promise<{ landed: T; produced: P; bytes: number }> {
  let gate: GatedArchiveStream | null = null;
  let producing: Promise<P> | null = null;
  let producerFailed = false;
  let producerError: unknown = null;

  const input: DedupArchiveStreamInput = {
    open: ({ signal }) => {
      if (gate) throw new Error('Archive stream was already opened');
      const opened = createGatedArchiveStream();
      gate = opened;
      producing = (async () => options.produce(opened.sink, signal))();
      producing.then(
        () => opened.complete(),
        (error: unknown) => {
          if (!signal.aborted) {
            producerFailed = true;
            producerError = error;
          }
          opened.fail(error instanceof Error ? error : new Error(String(error)));
        }
      );
      return opened.output;
    },
    bytes: () => gate?.bytes() ?? 0,
  };

  try {
    const landed = await options.land(input);
    const started = producing as Promise<P> | null;
    if (!started) {
      throw new Error('Internal error: deduplicated landing never read the archive stream');
    }
    const produced = await started;
    return { landed, produced, bytes: input.bytes() };
  } catch (error) {
    const started = producing as Promise<P> | null;
    if (started) await started.catch(() => {});
    if (producerFailed) throw producerError;
    throw error;
  }
}
