/**
 * Single-pass inspection of freshly packed archives.
 *
 * Producers pipe the bytes they are writing through `createArtifactInspector`
 * so the archive is hashed and self-tested (streaming gunzip + tar-header walk)
 * on the same chunks that go to the file. No second read of the plaintext is
 * needed before encryption/landing. `inspectArtifactFile` is the one-read
 * fallback for producers whose bytes never pass through Node (e.g. shell
 * redirects).
 *
 * This module is the ONE implementation of the gzip/tar self-test; both the
 * streaming inspector and `verifyArchiveSelfTest` use it.
 */
import { createHash } from 'crypto';
import { createReadStream } from 'fs';
import { Transform, Writable, type TransformCallback } from 'stream';
import { pipeline } from 'stream/promises';
import { createGunzip } from 'zlib';
import { extract } from 'tar-stream';

export type ArchiveSelfTestKind = 'gzip' | 'tar.gz';

export type ArchiveSelfTestResult = {
  kind: ArchiveSelfTestKind;
  /** Compressed size of the tested file. */
  bytes: number;
  /** Tar member count for `.tar.gz`; null for a plain gzip stream. */
  members: number | null;
};

export type ArtifactInspection = {
  sha256: string;
  bytes: number;
  selfTest: ArchiveSelfTestResult | null;
};

export type ArtifactInspector = Transform & {
  /**
   * Resolves with the digest + size + self-test result once the stream ends.
   * Rejects with `Archive self-test failed: …` if the archive is invalid, even
   * though the pass-through kept forwarding/hashing the bytes so the producer
   * pipeline itself does not fail on our account.
   */
  result(): Promise<ArtifactInspection>;
};

/**
 * Which integrity test applies to an archive name. Encrypted archives
 * (`.age`) are skipped: the plaintext is tested before encryption.
 */
export function archiveSelfTestKind(archiveName: string): ArchiveSelfTestKind | null {
  const lower = archiveName.trim().toLowerCase().replace(/\.partial$/, '');
  if (lower.endsWith('.tar.gz') || lower.endsWith('.tgz')) return 'tar.gz';
  if (lower.endsWith('.gz')) return 'gzip';
  return null;
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message || error.name;
  return String(error);
}

/** Invalid archive detected by the streaming self-test. */
export class ArchiveSelfTestError extends Error {
  constructor(cause: unknown) {
    super(`Archive self-test failed: ${describeError(cause)}`);
    this.name = 'ArchiveSelfTestError';
  }
}

type TesterFailure = { error: unknown };

/**
 * Streaming gzip/tar self-test fed from the inspector transform. `write` only
 * resolves once the tester accepted the chunk (or failed), so the producer and
 * downstream file see real backpressure. Once the archive is known bad the
 * tester is destroyed and fails fast; the inspector stops feeding it and keeps
 * forwarding/hashing bytes.
 */
class ArchiveSelfTester {
  private readonly gunzip = createGunzip();
  private readonly parser: ReturnType<typeof extract> | null;
  private readonly wakeups = new Set<() => void>();
  private failure: TesterFailure | null = null;
  private members = 0;
  private ended = false;
  private readonly done: Promise<void>;
  private settleDone!: () => void;

  constructor(readonly kind: ArchiveSelfTestKind) {
    this.done = new Promise<void>((resolve) => {
      this.settleDone = resolve;
    });
    this.gunzip.on('error', (error) => this.recordFailure(error));

    if (kind === 'tar.gz') {
      const parser = extract();
      this.parser = parser;
      parser.on('error', (error) => this.recordFailure(error));
      parser.on('entry', (_header, stream, next) => {
        this.members += 1;
        stream.on('error', (error) => this.recordFailure(error));
        stream.on('end', () => next());
        stream.resume();
      });
      parser.on('finish', () => this.settleDone());
      this.gunzip.pipe(parser);
    } else {
      this.parser = null;
      const discard = new Writable({
        write(_chunk, _encoding, callback) {
          callback();
        },
      });
      discard.on('error', (error) => this.recordFailure(error));
      discard.on('finish', () => this.settleDone());
      this.gunzip.pipe(discard);
    }
  }

  get memberCount(): number {
    return this.members;
  }

  getFailure(): TesterFailure | null {
    return this.failure;
  }

  private recordFailure(error: unknown): void {
    if (this.failure) return;
    this.failure = { error };
    for (const wake of [...this.wakeups]) wake();
    this.wakeups.clear();
    try {
      this.gunzip.destroy();
    } catch {
      // Already gone.
    }
    try {
      this.parser?.destroy();
    } catch {
      // Already gone.
    }
    this.settleDone();
  }

  /**
   * Feed one compressed chunk to zlib and resolve once it accepted it. Waiting
   * for the write callback + drain keeps the producer bounded by zlib's
   * highWaterMark while the parser/discard consumes the decompressed output.
   */
  write(chunk: Buffer): Promise<void> {
    if (this.failure || this.gunzip.destroyed) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let settled = false;
      let returned = false;
      let callbackDone = false;
      let accepted = false;
      let drained = false;
      const onDrain = () => {
        drained = true;
        check();
      };

      const finish = () => {
        if (settled) return;
        settled = true;
        this.gunzip.removeListener('drain', onDrain);
        this.wakeups.delete(check);
        resolve();
      };
      const check = () => {
        if (this.failure) {
          finish();
          return;
        }
        if (returned && callbackDone && (accepted || drained)) finish();
      };

      this.wakeups.add(check);
      const onWritten = (error?: Error | null) => {
        callbackDone = true;
        if (error) {
          this.recordFailure(error);
          finish();
          return;
        }
        check();
      };

      try {
        accepted = this.gunzip.write(chunk, onWritten);
        if (accepted) drained = true;
        else this.gunzip.once('drain', onDrain);
      } catch (error) {
        this.recordFailure(error);
        finish();
        return;
      }
      returned = true;
      check();
    });
  }

  async finish(): Promise<void> {
    if (this.failure) return;
    if (!this.ended) {
      this.ended = true;
      try {
        this.gunzip.end();
      } catch (error) {
        this.recordFailure(error);
        return;
      }
    }
    await this.done;
  }

  destroy(): void {
    try {
      this.gunzip.destroy();
    } catch {
      // Already gone.
    }
    try {
      this.parser?.destroy();
    } catch {
      // Already gone.
    }
    this.settleDone();
  }
}

type Outcome =
  | { ok: true; value: ArtifactInspection }
  | { ok: false; error: ArchiveSelfTestError };

class ArtifactInspectorTransform extends Transform implements ArtifactInspector {
  private readonly hash = createHash('sha256');
  private readonly kind: ArchiveSelfTestKind | null;
  private readonly tester: ArchiveSelfTester | null;
  private bytes = 0;
  private failure: TesterFailure | null = null;
  private finalized = false;
  private readonly settled: Promise<Outcome>;
  private settle!: (outcome: Outcome) => void;

  constructor(archiveName: string) {
    super();
    this.kind = archiveSelfTestKind(archiveName);
    this.tester = this.kind ? new ArchiveSelfTester(this.kind) : null;
    this.settled = new Promise<Outcome>((resolve) => {
      this.settle = resolve;
    });
  }

  override _transform(
    chunk: Buffer | string,
    encoding: BufferEncoding,
    callback: TransformCallback
  ): void {
    void (async () => {
      try {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding);
        this.hash.update(bytes);
        this.bytes += bytes.length;
        if (this.tester && !this.failure) {
          try {
            await this.tester.write(bytes);
          } catch (error) {
            this.failure ??= { error };
            this.tester.destroy();
          }
          this.failure ??= this.tester.getFailure();
        }
        callback(null, bytes);
      } catch (error) {
        callback(error instanceof Error ? error : new Error(String(error)));
      }
    })();
  }

  override _flush(callback: TransformCallback): void {
    void (async () => {
      if (this.tester && !this.failure) {
        try {
          await this.tester.finish();
        } catch (error) {
          this.failure ??= { error };
        }
        this.failure ??= this.tester.getFailure();
      }
      this.finalize();
      callback();
    })();
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    if (!this.finalized) {
      if (!this.failure) {
        this.failure = {
          error: error ?? new Error('Artifact inspection stream closed before completion'),
        };
      }
      this.finalize();
    }
    this.tester?.destroy();
    callback(error);
  }

  private finalize(): void {
    if (this.finalized) return;
    this.finalized = true;
    if (this.failure) {
      this.settle({ ok: false, error: new ArchiveSelfTestError(this.failure.error) });
      return;
    }
    this.settle({
      ok: true,
      value: {
        sha256: this.hash.digest('hex'),
        bytes: this.bytes,
        selfTest: this.kind
          ? {
              kind: this.kind,
              bytes: this.bytes,
              members: this.kind === 'tar.gz' ? (this.tester?.memberCount ?? 0) : null,
            }
          : null,
      },
    });
  }

  result(): Promise<ArtifactInspection> {
    return this.settled.then((outcome) => {
      if (!outcome.ok) throw outcome.error;
      return outcome.value;
    });
  }
}

/**
 * Pass-through Transform that hashes every byte and streams the same chunks to
 * the gzip/tar self-test. Unknown archive names (no `.gz` suffix) only hash.
 */
export function createArtifactInspector(archiveName: string): ArtifactInspector {
  return new ArtifactInspectorTransform(archiveName);
}

/**
 * One-read fallback: hash + self-test an existing file without a second pass.
 * Used only when the producer cannot tee its bytes through Node.
 */
export async function inspectArtifactFile(
  filePath: string,
  archiveName: string
): Promise<ArtifactInspection> {
  const inspector = createArtifactInspector(archiveName);
  const discard = new Writable({
    write(_chunk, _encoding, callback) {
      callback();
    },
  });
  await pipeline(createReadStream(filePath), inspector, discard);
  return inspector.result();
}
