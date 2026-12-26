/**
 * Stream a command's stdout into a local file (or a local file into a command's
 * stdin) over the system `ssh` binary.
 *
 * rsync/scp need a complete file on one side before the transfer starts, which
 * forces commands like `tar czf <file>` to write a temporary archive on the
 * remote host. A remote with a large volume and almost no free `/tmp` cannot do
 * that (`gzip: short write: No space left on device`). Commands that can write
 * to stdout (`tar czf -`, `pg_dump`, ...) use these helpers instead: bytes are
 * piped straight from the remote command to a file on this host, respecting
 * backpressure and never buffering the archive in memory.
 *
 * The ssh argv comes from {@link sshCliArgv}, so identity files, `-F /dev/null`,
 * the pinned known_hosts file, the port and BatchMode behave exactly like the
 * rsync/scp calls in this app.
 *
 * `spawnImpl` is an injectable seam: tests provide a fake child process instead
 * of mocking `child_process` (Bun module mocks are process-wide).
 */
import { spawn } from 'child_process';
import { createReadStream, createWriteStream } from 'fs';
import fs from 'fs/promises';
import path from 'path';
import { Transform, type Readable, type Writable } from 'stream';
import { pipeline } from 'stream/promises';
import { bandwidthLimitBytesPerSecond } from '@/lib/backup/bandwidth';
import { createThrottleTransform, TokenBucket } from '@/lib/net/throttle';
import { sshCliArgv, sshUserHost } from './rsync';

/** Cap on remote stderr kept for error messages (logs are already size-capped). */
const STDERR_LIMIT = 16 * 1024;

export type StreamSpawnOptions = {
  stdio: ['ignore' | 'pipe', 'ignore' | 'pipe', 'ignore' | 'pipe'];
  signal?: AbortSignal;
};

/**
 * Minimal surface of a spawned process used here. Kept structural so tests can
 * pass a lightweight fake without typing all of `ChildProcess`.
 */
export type StreamChildProcess = {
  stdout: Readable | null;
  stderr: Readable | null;
  stdin: Writable | null;
  once(event: 'error', listener: (error: Error) => void): unknown;
  once(
    event: 'exit',
    listener: (code: number | null, signal: NodeJS.Signals | null) => void
  ): unknown;
  once(
    event: 'close',
    listener: (code: number | null, signal: NodeJS.Signals | null) => void
  ): unknown;
  kill(signal?: NodeJS.Signals): boolean;
};

export type StreamSpawn = (
  command: string,
  args: readonly string[],
  options: StreamSpawnOptions
) => StreamChildProcess;

const defaultSpawn: StreamSpawn = (command, args, options) =>
  spawn(
    command,
    [...args],
    options as Parameters<typeof spawn>[2]
  ) as unknown as StreamChildProcess;

/** SSH endpoint used by the remote streaming helpers (same fields as rsync/scp). */
export type SshCommandTarget = {
  username: string;
  host: string;
  port: number;
  /** Path to the temporary identity file written by `writeTemporarySshIdentityFile`. */
  identityKeyPath: string;
};

function collectStderr(limit = STDERR_LIMIT): { onChunk: (chunk: unknown) => void; value: () => string } {
  let text = '';
  let truncated = false;
  return {
    onChunk(chunk: unknown) {
      const piece = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      if (text.length >= limit) {
        truncated = true;
        return;
      }
      const room = limit - text.length;
      text += piece.slice(0, room);
      if (piece.length > room) truncated = true;
    },
    value() {
      const trimmed = text.trim();
      if (!trimmed) return '';
      return truncated ? `${trimmed}\n…(stderr truncated)` : trimmed;
    },
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

type StreamingRunOptions = {
  argv: string[];
  outputPath?: string;
  /**
   * Writable that receives stdout instead of `outputPath` (mutually exclusive).
   * The pipeline calls `end()` on it when stdout ends, before the exit status
   * is known: a sink that must not look complete on failure defers its own
   * completion until this function resolves (see `dedup-archive-stream.ts`).
   */
  outputStream?: Writable;
  inputPath?: string;
  /**
   * Already-open stream piped into stdin (mutually exclusive with
   * `inputPath`); e.g. a deduplicated artifact materialized on the fly. An
   * error on it kills the command and fails the run with that error.
   */
  inputStream?: Readable;
  /** Label for `inputStream` in error messages. */
  inputLabel?: string;
  /**
   * On an input read failure, only close stdin instead of killing the command
   * (for commands that refuse an incomplete input on their own and must run
   * their cleanup). The run still fails with the input error.
   */
  keepRunningOnInputError?: boolean;
  /** Small stdin payload (mutually exclusive with `inputPath`). */
  stdinData?: string | Buffer;
  signal?: AbortSignal;
  spawnImpl?: StreamSpawn;
  /** Pace bytes received on stdout at this rate (bytes per second). */
  bandwidthBytesPerSecond?: number;
  /** Abort and fail when stdout exceeds this many bytes (optional cap). */
  maxBytes?: number;
  /** Short operation label used in error messages. */
  label: string;
  /** Pass-through transform inserted on the receive side before the output file. */
  outputTransform?: Transform;
} & ExitPolicy;

/**
 * Lets a caller accept a non-zero exit whose stderr only holds known harmless
 * notices (e.g. tar on a live folder). It returns the text to report as
 * `stderr`, or null to fail as usual. Signals and stream errors always fail.
 */
export type ExitPolicy = {
  acceptExit?: (result: { code: number; stderr: string }) => string | null;
  /** Characters of stderr kept (a policy must see all of it). */
  stderrLimit?: number;
};

type StreamDirection = 'stdin' | 'stdout';
type StreamTask = { kind: StreamDirection; done: Promise<void> };

/**
 * EPIPE / premature close / destroyed pipe mean the *other* side went away
 * (the remote stopped reading stdin, or its stdout closed); pipeline copies the
 * same error onto both ends, so they must not be reported as local file errors.
 */
function isPipeClosedError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return (
    code === 'EPIPE' ||
    code === 'ERR_STREAM_PREMATURE_CLOSE' ||
    code === 'ERR_STREAM_DESTROYED'
  );
}

/** How long to wait for stdio EOF after the process exited (see `bounded`). */
const STDIO_DRAIN_GRACE_MS = 500;

/**
 * Resolve when `promise` settles or after `ms`, whichever comes first. A
 * descendant that inherited the child's stdio can keep the pipes open long
 * after the direct child is gone; a failure report must not wait for it.
 */
function bounded(promise: Promise<void>, ms: number): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    timer.unref?.();
    promise.then(finish, finish);
  });
}

async function runStreaming(
  options: StreamingRunOptions
): Promise<{ bytes: number; stderr: string }> {
  const spawnImpl = options.spawnImpl ?? defaultSpawn;
  const stderr = collectStderr(options.stderrLimit);

  // The output directory must exist *before* the process starts: an await
  // between spawn and attaching the stdout pipeline leaves nobody draining the
  // pipe, so a command that writes and exits immediately (`printf abc`) can
  // lose its whole output and the run would "succeed" with 0 bytes.
  if (options.outputPath) {
    try {
      await fs.mkdir(path.dirname(options.outputPath), { recursive: true });
    } catch (error) {
      throw new Error(
        `${options.label} failed: cannot create the output directory for ${options.outputPath}: ${errorMessage(error)}`
      );
    }
  }

  if (options.outputPath && options.outputStream) {
    throw new Error(`${options.label} failed: outputPath and outputStream are mutually exclusive`);
  }
  if (options.inputPath && options.inputStream) {
    options.inputStream.destroy();
    throw new Error(`${options.label} failed: inputPath and inputStream are mutually exclusive`);
  }
  const wantsStdin =
    Boolean(options.inputPath || options.inputStream) || options.stdinData !== undefined;
  const wantsStdout = Boolean(options.outputPath || options.outputStream);
  let child: StreamChildProcess;
  try {
    child = spawnImpl(options.argv[0]!, options.argv.slice(1), {
      stdio: [
        wantsStdin ? 'pipe' : 'ignore',
        wantsStdout ? 'pipe' : 'ignore',
        'pipe',
      ],
      signal: options.signal,
    });
  } catch (error) {
    // A custom spawn implementation may throw synchronously (invalid argv,
    // already-aborted signal).
    options.inputStream?.destroy();
    throw new Error(`${options.label} failed: ${errorMessage(error)}`);
  }
  child.stderr?.on('data', (chunk: unknown) => stderr.onChunk(chunk));

  let exitCode: number | null = null;
  let exitSignal: NodeJS.Signals | null = null;
  let spawnError: Error | null = null;
  let exited = false;
  // Never reject: under Node an unhandled rejection from a child 'error' event
  // (ENOENT/EACCES/EMFILE, AbortSignal) terminates the whole process while
  // another await is pending.
  //
  // Settle on 'exit' as well as 'close': 'close' waits for every stdio pipe to
  // close, and a descendant that inherited them (or a command killed while a
  // child still holds stdin) can delay it for seconds even though the process
  // is gone. The stdout pipeline below still flushes the bytes.
  const exit = new Promise<void>((resolve) => {
    const settle = (code: number | null, signal: NodeJS.Signals | null) => {
      if (exited) return;
      exitCode = code;
      exitSignal = signal;
      exited = true;
      resolve();
    };
    child.once('error', (error) => {
      spawnError = error as Error;
      exited = true;
      resolve();
    });
    child.once('exit', (code, signal) => settle(code, signal));
    child.once('close', (code, signal) => settle(code, signal));
  });
  const closed = new Promise<void>((resolve) => {
    child.once('close', () => resolve());
  });

  // Attach both directions synchronously, immediately after spawn. Any await
  // here gives the child time to fill and close its stdout pipe before a reader
  // exists; the bytes are then lost.
  let inputReadError: Error | null = null;
  let outputWriteError: Error | null = null;
  const input: Readable | null = options.inputPath
    ? createReadStream(options.inputPath)
    : (options.inputStream ?? null);
  input?.once('error', (error) => {
    if (!isPipeClosedError(error)) inputReadError = error;
  });
  const fileOutput = options.outputPath ? createWriteStream(options.outputPath) : null;
  const output: Writable | null = fileOutput ?? options.outputStream ?? null;
  output?.once('error', (error) => {
    if (!isPipeClosedError(error)) outputWriteError = error;
  });
  let streamedBytes = 0;
  // Destroying a not-yet-opened write stream still opens and closes the file
  // asynchronously; wait for 'close' so a failed run cannot delete the partial
  // file first and leave a fresh 0-byte one behind.
  const outputClosed = fileOutput
    ? new Promise<void>((resolve) => {
        if (fileOutput.closed) resolve();
        else fileOutput.once('close', () => resolve());
      })
    : Promise.resolve();

  const structuralError =
    wantsStdin && !child.stdin
      ? new Error('the spawned process has no stdin stream')
      : wantsStdout && !child.stdout
        ? new Error('the spawned process has no stdout stream')
        : null;

  const streamTasks: StreamTask[] = [];
  let byteLimitError: Error | null = null;
  if (input) {
    if (child.stdin) {
      streamTasks.push({ kind: 'stdin', done: pipeline(input, child.stdin) });
    } else {
      input.destroy();
    }
  } else if (options.stdinData !== undefined && child.stdin) {
    const stdin = child.stdin;
    stdin.on('error', (error) => {
      // The remote may exit before reading all input; its exit status is the
      // real error. Ignore closed-pipe errors here.
      if (!isPipeClosedError(error) && !inputReadError) {
        inputReadError = error as Error;
      }
    });
    stdin.end(options.stdinData);
  }
  if (output) {
    if (child.stdout) {
      // A throttle transform on the receive side makes backpressure reach the
      // remote command (tar/gzip/dump), so a bandwidth limit really slows the
      // producer instead of buffering unbounded data in memory.
      const throttle =
        options.bandwidthBytesPerSecond && options.bandwidthBytesPerSecond > 0
          ? createThrottleTransform(options.bandwidthBytesPerSecond)
          : null;
      const maxBytes = options.maxBytes;
      let limiter: Transform | null = null;
      if (maxBytes !== undefined) {
        let received = 0;
        limiter = new Transform({
          transform(chunk: Buffer | Uint8Array | string, _encoding, callback) {
            const length =
              typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.byteLength;
            received += length;
            if (received > maxBytes) {
              const error = new Error(
                `remote output exceeded maximum of ${maxBytes} bytes`
              );
              byteLimitError = error;
              callback(error);
              return;
            }
            callback(null, chunk);
          },
        });
      }
      const stages: Transform[] = [];
      if (limiter) stages.push(limiter);
      if (throttle) stages.push(throttle);
      if (options.outputTransform) stages.push(options.outputTransform);
      if (!fileOutput) {
        // A caller-owned sink has no file to stat: count what reaches it.
        stages.push(
          new Transform({
            transform(chunk: Buffer | Uint8Array | string, _encoding, callback) {
              streamedBytes +=
                typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.byteLength;
              callback(null, chunk);
            },
          })
        );
      }
      const stdoutDone = pipeline(child.stdout, ...stages, output);
      streamTasks.push({ kind: 'stdout', done: stdoutDone });
    } else {
      output.destroy();
    }
  }
  for (const task of streamTasks) {
    // A local failure (unwritable output, missing input, ENOSPC) leaves the
    // remote command running and waiting on a pipe nobody reads. Stop it; the
    // error below names the local cause instead of the SIGTERM it produces.
    task.done.catch(() => {
      if (exited) return;
      if (task.kind === 'stdin' && options.keepRunningOnInputError && inputReadError) return;
      try {
        child.kill();
      } catch {
        // Already gone.
      }
    });
  }

  await exit;

  // A spawn error or an abort can leave descendants holding the stdio pipes
  // open (Node kills only the direct child), so EOF may never arrive. Do not
  // wait for the streams in that case: the process never ran (or was aborted)
  // and there is no complete archive to flush.
  let streamFailures: Array<{ kind: StreamDirection; error: unknown }> = [];
  if (!spawnError) {
    // stderr is a separate pipe: the process can 'exit' before its last bytes
    // are read, so give 'close' (all stdio drained) a moment before building
    // the message/log — bounded because a killed descendant may hold the pipes.
    await bounded(closed, STDIO_DRAIN_GRACE_MS);
    const results = await Promise.allSettled(streamTasks.map((task) => task.done));
    streamFailures = results.flatMap((result, index) =>
      result.status === 'rejected'
        ? [{ kind: streamTasks[index]!.kind, error: result.reason }]
        : []
    );
  } else {
    input?.destroy();
    fileOutput?.destroy();
    await outputClosed;
  }

  const failureOf = (kind: StreamDirection): unknown =>
    streamFailures.find((failure) => failure.kind === kind)?.error ?? null;

  const fail = async (reason: string): Promise<never> => {
    // Never leave a truncated archive behind: a caller retrying (or landing the
    // file) must not mistake it for a complete backup.
    if (options.outputPath) {
      await fs.rm(options.outputPath, { force: true }).catch(() => {});
    }
    const detail = stderr.value();
    throw new Error(`${options.label} failed: ${detail ? `${reason}: ${detail}` : reason}`);
  };

  if (spawnError) return fail(errorMessage(spawnError));
  if (structuralError) return fail(structuralError.message);
  // Local causes first: our own kill would otherwise mask them with SIGTERM.
  if (byteLimitError) return fail(errorMessage(byteLimitError));
  if (inputReadError) {
    return fail(
      `cannot read ${options.inputPath ?? options.inputLabel ?? 'the input stream'}: ${errorMessage(inputReadError)}`
    );
  }
  if (outputWriteError) {
    return fail(`local write failed: ${errorMessage(outputWriteError)}`);
  }
  if (exitSignal) return fail(`terminated by signal ${exitSignal}`);
  let acceptedStderr: string | null = null;
  if (exitCode !== null && exitCode !== 0) {
    acceptedStderr = options.acceptExit?.({ code: exitCode, stderr: stderr.value() }) ?? null;
    if (acceptedStderr === null) return fail(`exited with code ${exitCode}`);
  }
  const stdinFailure = failureOf('stdin');
  if (stdinFailure) {
    // The remote stopped reading the input and left: a non-zero exit (with its
    // stderr) explains more than the resulting EPIPE, and a successful exit
    // means the input was simply never consumed.
    return fail('remote command exited before consuming the input');
  }
  const stdoutFailure = failureOf('stdout');
  if (stdoutFailure) {
    return fail(`output stream failed: ${errorMessage(stdoutFailure)}`);
  }
  if (exitCode === null) return fail('exited without a status code');

  const bytes = options.outputPath
    ? (await fs.stat(options.outputPath)).size
    : streamedBytes;
  return { bytes, stderr: acceptedStderr ?? stderr.value() };
}

/** Build `ssh … user@host <remoteCommand>` argv (single argv token for the command). */
export async function buildSshCommandArgv(
  target: SshCommandTarget,
  remoteCommand: string
): Promise<string[]> {
  if (!remoteCommand.trim()) {
    throw new Error('Remote command is required');
  }
  if (remoteCommand.includes('\0')) {
    throw new Error('Remote command contains a NUL byte');
  }
  const argv = await sshCliArgv({
    port: target.port,
    keyPath: target.identityKeyPath,
  });
  return [...argv, sshUserHost(target.username, target.host), remoteCommand];
}

/** Run `argv` and stream its stdout into `outputPath` (0 bytes / removed on failure). */
export async function streamCommandOutputToFile(options: {
  argv: string[];
  outputPath: string;
  signal?: AbortSignal;
  spawnImpl?: StreamSpawn;
  maxBytes?: number;
  label?: string;
  /** Pass-through transform on the receive side before the output file. */
  outputTransform?: Transform;
} & ExitPolicy): Promise<{ bytes: number; stderr: string }> {
  if (!options.argv.length) {
    throw new Error('Command argv is empty');
  }
  return runStreaming({
    argv: options.argv,
    outputPath: options.outputPath,
    signal: options.signal,
    spawnImpl: options.spawnImpl,
    maxBytes: options.maxBytes,
    label: options.label || 'Command',
    outputTransform: options.outputTransform,
    acceptExit: options.acceptExit,
    stderrLimit: options.stderrLimit,
  });
}

/**
 * Run `argv` and pipe its stdout into a caller-owned Writable (no file). The
 * promise resolves only after the process exited 0 and stdout drained into
 * the sink; `bytes` counts what reached it.
 */
export async function streamCommandOutputToStream(options: {
  argv: string[];
  outputStream: Writable;
  signal?: AbortSignal;
  spawnImpl?: StreamSpawn;
  label?: string;
  /** Pass-through transform on the receive side before the sink. */
  outputTransform?: Transform;
} & ExitPolicy): Promise<{ bytes: number; stderr: string }> {
  if (!options.argv.length) {
    throw new Error('Command argv is empty');
  }
  return runStreaming({
    argv: options.argv,
    outputStream: options.outputStream,
    signal: options.signal,
    spawnImpl: options.spawnImpl,
    label: options.label || 'Command',
    outputTransform: options.outputTransform,
    acceptExit: options.acceptExit,
    stderrLimit: options.stderrLimit,
  });
}

/** Run `argv` with `inputPath` streamed into its stdin (backpressure-aware). */
export async function streamFileToCommandInput(options: {
  argv: string[];
  /** Exactly one of `inputPath` / `inputStream`. */
  inputPath?: string;
  inputStream?: Readable;
  inputLabel?: string;
  keepRunningOnInputError?: boolean;
  signal?: AbortSignal;
  spawnImpl?: StreamSpawn;
  label?: string;
}): Promise<{ stderr: string }> {
  if (!options.argv.length) {
    options.inputStream?.destroy();
    throw new Error('Command argv is empty');
  }
  const result = await runStreaming({
    argv: options.argv,
    inputPath: options.inputPath,
    inputStream: options.inputStream,
    inputLabel: options.inputLabel,
    keepRunningOnInputError: options.keepRunningOnInputError,
    signal: options.signal,
    spawnImpl: options.spawnImpl,
    label: options.label || 'Command',
  });
  return { stderr: result.stderr };
}

/**
 * Execute `remoteCommand` over SSH and stream stdout into `outputPath`.
 * On a non-zero exit (or a killed process) the partial file is deleted and the
 * error includes the remote stderr (truncated).
 */
export async function streamRemoteCommandToFile(
  options: SshCommandTarget & {
    remoteCommand: string;
    outputPath: string;
    /** Optional small stdin payload for the remote command. */
    stdin?: string | Buffer;
    signal?: AbortSignal;
    spawnImpl?: StreamSpawn;
    /** Cap the receive rate in KiB/s (rsync --bwlimit unit). Omitted/null = unlimited. */
    bandwidthLimitKbps?: number | null;
    /** Fail and abort the remote command when stdout exceeds this many bytes. */
    maxBytes?: number;
    /** Pass-through transform on the receive side before the output file. */
    outputTransform?: Transform;
  } & ExitPolicy
): Promise<{ bytes: number; stderr: string }> {
  const argv = await buildSshCommandArgv(options, options.remoteCommand);
  return runStreaming({
    argv,
    outputPath: options.outputPath,
    stdinData: options.stdin,
    signal: options.signal,
    spawnImpl: options.spawnImpl,
    maxBytes: options.maxBytes,
    bandwidthBytesPerSecond:
      options.bandwidthLimitKbps != null
        ? bandwidthLimitBytesPerSecond(options.bandwidthLimitKbps)
        : undefined,
    label: 'SSH command',
    outputTransform: options.outputTransform,
    acceptExit: options.acceptExit,
    stderrLimit: options.stderrLimit,
  });
}

/**
 * Execute `remoteCommand` over SSH and pipe stdout into a caller-owned
 * Writable. Same exit/stderr semantics as {@link streamRemoteCommandToFile};
 * nothing is written to disk on this host.
 */
export async function streamRemoteCommandToStream(
  options: SshCommandTarget & {
    remoteCommand: string;
    outputStream: Writable;
    stdin?: string | Buffer;
    signal?: AbortSignal;
    spawnImpl?: StreamSpawn;
    /** Cap the receive rate in KiB/s (rsync --bwlimit unit). Omitted/null = unlimited. */
    bandwidthLimitKbps?: number | null;
    /** Pass-through transform on the receive side before the sink. */
    outputTransform?: Transform;
  } & ExitPolicy
): Promise<{ bytes: number; stderr: string }> {
  const argv = await buildSshCommandArgv(options, options.remoteCommand);
  return runStreaming({
    argv,
    outputStream: options.outputStream,
    stdinData: options.stdin,
    signal: options.signal,
    spawnImpl: options.spawnImpl,
    bandwidthBytesPerSecond:
      options.bandwidthLimitKbps != null
        ? bandwidthLimitBytesPerSecond(options.bandwidthLimitKbps)
        : undefined,
    label: 'SSH command',
    outputTransform: options.outputTransform,
    acceptExit: options.acceptExit,
    stderrLimit: options.stderrLimit,
  });
}

export type StreamingRemoteCompletion = {
  code: number | null;
  signal: NodeJS.Signals | null;
  stderr: string;
  spawnError: Error | null;
};

export type StreamingRemoteOutput = {
  stdout: AsyncIterable<Buffer>;
  completion: Promise<StreamingRemoteCompletion>;
  /** Kill the remote process and tear down its stdout (call on early exit). */
  kill: () => void;
};

function sleepAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error('Operation aborted'));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason instanceof Error ? signal!.reason : new Error('Operation aborted'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Spawn `remoteCommand` over SSH and expose its stdout as a paced async
 * iterable (backpressure reaches the remote process) plus a completion promise
 * with exit code/stderr. Used by the incremental path source (GNU `find`
 * listing and `tar -cf -` fetch) where streaming must not require a temp file.
 */
export type StreamingOutputOptions = {
  stdin?: string | Buffer;
  signal?: AbortSignal;
  spawnImpl?: StreamSpawn;
  /** Cap the receive rate in KiB/s. Omitted/null = unlimited. */
  bandwidthLimitKbps?: number | null;
  maxBytes?: number;
  /** Cap on stderr kept in the completion result (default 16 KiB). */
  stderrLimit?: number;
  label?: string;
};

export async function streamRemoteCommandOutput(
  options: SshCommandTarget & StreamingOutputOptions & { remoteCommand: string }
): Promise<StreamingRemoteOutput> {
  const argv = await buildSshCommandArgv(options, options.remoteCommand);
  return streamCommandOutput({ ...options, argv });
}

/**
 * Same as `streamRemoteCommandOutput` for a process on this host (`argv`):
 * paced stdout iterable + completion with exit code/stderr + kill.
 */
export async function streamCommandOutput(
  options: StreamingOutputOptions & { argv: readonly string[] }
): Promise<StreamingRemoteOutput> {
  const argv = options.argv;
  if (argv.length === 0 || !argv[0]) throw new Error('Command is required');
  const spawnImpl = options.spawnImpl ?? defaultSpawn;
  const stderr = collectStderr(options.stderrLimit);
  const signal = options.signal;
  const label = options.label || 'SSH command';
  const wantsStdin = options.stdin !== undefined;

  let child: StreamChildProcess;
  try {
    child = spawnImpl(argv[0]!, argv.slice(1), {
      stdio: [wantsStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      signal,
    });
  } catch (error) {
    throw new Error(`${label} failed: ${errorMessage(error)}`);
  }
  child.stderr?.on('data', (chunk: unknown) => stderr.onChunk(chunk));

  let exitCode: number | null = null;
  let exitSignal: NodeJS.Signals | null = null;
  let spawnError: Error | null = null;
  let exited = false;
  let stdinError: Error | null = null;
  const exit = new Promise<void>((resolve) => {
    const settle = (code: number | null, sig: NodeJS.Signals | null) => {
      if (exited) return;
      exitCode = code;
      exitSignal = sig;
      exited = true;
      resolve();
    };
    child.once('error', (error) => {
      spawnError = error instanceof Error ? error : new Error(String(error));
      exited = true;
      resolve();
    });
    child.once('exit', settle);
    child.once('close', settle);
  });
  const closed = new Promise<void>((resolve) => {
    child.once('close', () => resolve());
  });

  child.stdin?.on('error', (error) => {
    if (!isPipeClosedError(error)) stdinError = error as Error;
  });
  if (wantsStdin) {
    if (!child.stdin) {
      try {
        child.kill();
      } catch {
        // Already gone.
      }
    } else {
      try {
        child.stdin.end(options.stdin);
      } catch (error) {
        if (!isPipeClosedError(error)) stdinError = error as Error;
      }
    }
  }

  const onAbort = () => {
    try {
      child.kill();
    } catch {
      // Already gone.
    }
  };
  if (signal?.aborted) onAbort();
  else signal?.addEventListener('abort', onAbort, { once: true });

  const completion: Promise<StreamingRemoteCompletion> = (async () => {
    await exit;
    if (!spawnError) await bounded(closed, STDIO_DRAIN_GRACE_MS);
    signal?.removeEventListener('abort', onAbort);
    let stderrText = stderr.value();
    if (spawnError) stderrText = stderrText || errorMessage(spawnError);
    if (stdinError && !stderrText) stderrText = errorMessage(stdinError);
    return {
      code: exitCode,
      signal: exitSignal,
      stderr: stderrText,
      spawnError,
    };
  })();

  const bytesPerSecond =
    options.bandwidthLimitKbps != null
      ? bandwidthLimitBytesPerSecond(options.bandwidthLimitKbps)
      : null;
  const bucket = bytesPerSecond ? new TokenBucket(bytesPerSecond) : null;
  const maxBytes = options.maxBytes;
  let totalBytes = 0;

  const stdout: AsyncIterable<Buffer> = (async function* () {
    if (!child.stdout) return;
    for await (const raw of child.stdout) {
      signal?.throwIfAborted();
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as Uint8Array);
      if (chunk.length === 0) continue;
      if (maxBytes !== undefined) {
        totalBytes += chunk.length;
        if (totalBytes > maxBytes) {
          onAbort();
          throw new Error(`remote output exceeded maximum of ${maxBytes} bytes`);
        }
      }
      if (!bucket) {
        yield chunk;
        continue;
      }
      const sliceSize = 64 * 1024;
      for (let offset = 0; offset < chunk.length; offset += sliceSize) {
        signal?.throwIfAborted();
        const slice = chunk.subarray(offset, Math.min(offset + sliceSize, chunk.length));
        const waitMs = bucket.reserve(slice.length);
        if (waitMs > 0) await sleepAbort(waitMs, signal);
        yield slice;
      }
    }
    signal?.throwIfAborted();
  })();

  return {
    stdout,
    completion,
    kill: () => {
      try {
        child.kill();
      } catch {
        // Already gone.
      }
      try {
        child.stdout?.destroy();
      } catch {
        // Already destroyed.
      }
    },
  };
}

/**
 * Stream `inputPath` into `remoteCommand`'s stdin over SSH (used by restores:
 * the artifact stays on this host and is never copied to a remote temp dir).
 */
export async function streamFileToRemoteCommand(
  options: SshCommandTarget & {
    remoteCommand: string;
    /** Exactly one of `inputPath` / `inputStream`. */
    inputPath?: string;
    inputStream?: Readable;
    inputLabel?: string;
    keepRunningOnInputError?: boolean;
    signal?: AbortSignal;
    spawnImpl?: StreamSpawn;
  }
): Promise<{ stderr: string }> {
  let argv: string[];
  try {
    argv = await buildSshCommandArgv(options, options.remoteCommand);
  } catch (error) {
    options.inputStream?.destroy();
    throw error;
  }
  const result = await runStreaming({
    argv,
    inputPath: options.inputPath,
    inputStream: options.inputStream,
    inputLabel: options.inputLabel,
    keepRunningOnInputError: options.keepRunningOnInputError,
    signal: options.signal,
    spawnImpl: options.spawnImpl,
    label: 'SSH command',
  });
  return { stderr: result.stderr };
}
