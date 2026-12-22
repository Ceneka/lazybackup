/**
 * Selective path restores must not change existing ancestor directories just
 * because a selected file was written inside them (creating a temp file or
 * overwriting can update a directory's mtime). Snapshot existing ancestor
 * directories (those not themselves part of the restoration) and put their
 * mode/mtime back after the transfer, on this host or over SSH.
 */
import fs from 'fs/promises';
import path from 'path';
import { shellSingleQuote } from '@/lib/ssh/rsync';

/** Relative ancestor directories (always including the target root) that are not selected themselves. */
export function implicitParentSelectionPaths(selection: readonly string[]): string[] {
  const selected = new Set(selection);
  const out = new Set<string>(['']);
  for (const item of selection) {
    if (!item) continue;
    const parts = item.split('/');
    let acc = '';
    for (let i = 0; i < parts.length - 1; i += 1) {
      acc = acc ? `${acc}/${parts[i]}` : parts[i]!;
      if (!selected.has(acc)) out.add(acc);
    }
  }
  return [...out];
}

export type LocalDirMetadataSnapshot = Array<{
  absPath: string;
  mode: number;
  atime: Date;
  mtime: Date;
}>;

export async function captureLocalExistingDirMetadata(
  root: string,
  relPaths: readonly string[]
): Promise<LocalDirMetadataSnapshot> {
  const snapshot: LocalDirMetadataSnapshot = [];
  for (const rel of relPaths) {
    const absPath = rel ? path.join(root, ...rel.split('/')) : root;
    const st = await fs.lstat(absPath).catch(() => null);
    if (!st || st.isSymbolicLink() || !st.isDirectory()) continue;
    snapshot.push({
      absPath,
      mode: st.mode & 0o7777,
      atime: st.atime,
      mtime: st.mtime,
    });
  }
  return snapshot;
}

export async function restoreLocalExistingDirMetadata(
  snapshot: LocalDirMetadataSnapshot
): Promise<void> {
  for (const item of snapshot) {
    const st = await fs.lstat(item.absPath).catch(() => null);
    if (!st || st.isSymbolicLink() || !st.isDirectory()) continue;
    await fs.chmod(item.absPath, item.mode).catch(() => {});
    await fs.utimes(item.absPath, item.atime, item.mtime).catch(() => {});
  }
}

export type RemoteDirMetadataSnapshot = Array<{
  absPath: string;
  mode: number;
  mtime: number;
}>;

type RemoteExecLike = {
  execCommand(
    command: string,
    options?: { signal?: AbortSignal }
  ): Promise<{
    code?: number | null;
    stdout?: string;
    stderr?: string;
    signal?: NodeJS.Signals | null;
  }>;
};

const MAX_REMOTE_BATCH_BYTES = 48 * 1024;

function joinRemoteTargetPath(root: string, rel: string): string {
  const trimmed = root.replace(/\/+$/, '');
  if (!rel) return root || '/';
  if (!trimmed) return `/${rel}`;
  return `${trimmed}/${rel}`;
}

const CAPTURE_REMOTE_DIRS_SCRIPT = [
  'for p in "$@"; do',
  '  if [ -d "$p" ] && [ ! -L "$p" ]; then',
  '    m=$(stat -c "%Y" -- "$p" 2>/dev/null) || { echo A; continue; }',
  '    a=$(stat -c "%a" -- "$p" 2>/dev/null) || { echo A; continue; }',
  '    echo "P $m $a"',
  '  else',
  '    echo A',
  '  fi',
  'done',
].join('\n');

export async function captureRemoteExistingDirMetadata(
  ssh: RemoteExecLike,
  targetRoot: string,
  relPaths: readonly string[],
  signal?: AbortSignal
): Promise<RemoteDirMetadataSnapshot> {
  const snapshot: RemoteDirMetadataSnapshot = [];
  const absPaths = relPaths.map((rel) => joinRemoteTargetPath(targetRoot, rel));
  if (absPaths.length === 0) return snapshot;
  let batch: Array<{ relIndex: number; absPath: string }> = [];
  let batchBytes = 0;
  const flush = async () => {
    if (batch.length === 0) return;
    const args = batch.map((item) => shellSingleQuote(item.absPath)).join(' ');
    const command = `sh -c ${shellSingleQuote(CAPTURE_REMOTE_DIRS_SCRIPT)} sh ${args}`;
    const result = await ssh.execCommand(command, signal ? { signal } : undefined).catch(() => null);
    if (result && (result.code === 0 || result.code == null)) {
      const lines = (result.stdout || '').split('\n');
      for (let i = 0; i < batch.length; i += 1) {
        const line = lines[i]?.trim() || '';
        if (!line.startsWith('P ')) continue;
        const parts = line.split(' ');
        const mtime = Number(parts[1]);
        const mode = parseInt(parts[2] || '', 8);
        if (!Number.isFinite(mtime) || !Number.isFinite(mode)) continue;
        snapshot.push({
          absPath: batch[i]!.absPath,
          mode: mode & 0o7777,
          mtime: Math.floor(mtime),
        });
      }
    }
    batch = [];
    batchBytes = 0;
  };
  for (const [relIndex, absPath] of absPaths.entries()) {
    const cost = Buffer.byteLength(absPath, 'utf8') + 16;
    if (cost > MAX_REMOTE_BATCH_BYTES) continue;
    if (batchBytes + cost > MAX_REMOTE_BATCH_BYTES) await flush();
    batch.push({ relIndex, absPath });
    batchBytes += cost;
  }
  await flush();
  return snapshot;
}

const RESTORE_REMOTE_DIRS_SCRIPT = [
  'while [ "$#" -ge 3 ]; do',
  '  p=$1; a=$2; m=$3; shift 3',
  '  chmod "$a" -- "$p" 2>/dev/null || true',
  '  touch -m -d "@$m" -- "$p" 2>/dev/null || true',
  'done',
].join('\n');

export async function restoreRemoteExistingDirMetadata(
  ssh: RemoteExecLike,
  snapshot: RemoteDirMetadataSnapshot,
  signal?: AbortSignal
): Promise<void> {
  if (snapshot.length === 0) return;
  let batch: string[] = [];
  let batchBytes = 0;
  const flush = async () => {
    if (batch.length === 0) return;
    const command = `sh -c ${shellSingleQuote(RESTORE_REMOTE_DIRS_SCRIPT)} sh ${batch.join(' ')}`;
    await ssh.execCommand(command, signal ? { signal } : undefined).catch(() => null);
    batch = [];
    batchBytes = 0;
  };
  for (const item of snapshot) {
    const args = [
      shellSingleQuote(item.absPath),
      shellSingleQuote(item.mode.toString(8)),
      shellSingleQuote(String(item.mtime)),
    ];
    const cost = args.reduce((n, a) => n + Buffer.byteLength(a, 'utf8') + 1, 0);
    if (batchBytes + cost > MAX_REMOTE_BATCH_BYTES && batch.length > 0) await flush();
    batch.push(...args);
    batchBytes += cost;
  }
  await flush();
}
