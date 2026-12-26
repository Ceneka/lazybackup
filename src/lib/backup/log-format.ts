export const LOG_SECTION = {
  preBackup: '========== Pre-Backup Commands ==========',
  postBackup: '========== Post-Backup Commands ==========',
  onFailure: '========== On-Failure Commands ==========',
  transferRsync: '========== Backup Transfer (rsync) ==========',
  transferScp: '========== Backup Transfer (scp) ==========',
  transferSsh: '========== Backup Transfer (ssh) ==========',
  transferDocker: '========== Docker Volume Backup ==========',
  transferDatabase: '========== Database Dump Backup ==========',
  transferInstance: '========== LazyBackup Instance Backup ==========',
  fileRetention: '========== File Retention ==========',
  warnings: '========== Transfer Warnings ==========',
  restore: '========== Restore ==========',
} as const;

const TRANSFER_HEADER_RE =
  /={10} (?:Backup Transfer \((?:rsync|scp|ssh)\)|Docker Volume Backup|Database Dump Backup|LazyBackup Instance Backup) ={10}/;

type CommandResult = {
  stdout: string;
  stderr: string;
  code?: number | null;
};

export function formatPreBackupCommandLog(command: string, result: CommandResult): string {
  const lines = [`$ ${command}`, `exit code: ${result.code ?? 'unknown'}`];

  if (result.stdout?.trim()) {
    lines.push('--- stdout ---', result.stdout.trimEnd());
  }

  if (result.stderr?.trim()) {
    lines.push('--- stderr ---', result.stderr.trimEnd());
  }

  if (!result.stdout?.trim() && !result.stderr?.trim()) {
    lines.push('(no output)');
  }

  return lines.join('\n');
}

export function buildPreBackupLog(commandLogs: string[]): string {
  if (commandLogs.length === 0) {
    return '';
  }

  return [LOG_SECTION.preBackup, '', commandLogs.join('\n\n')].join('\n');
}

/** Post-backup / on-failure command block (same shape as the pre-backup log). */
export function buildLifecycleCommandLog(section: string, commandLogs: string[]): string {
  if (!section || commandLogs.length === 0) {
    return '';
  }
  return [section, '', commandLogs.join('\n\n')].join('\n');
}

export function combineBackupLog(
  preBackupLog: string,
  transferLog: string,
  method: string,
  fileRetentionLog = '',
  transferStderr = '',
  postBackupLog = ''
): string {
  const transferHeader =
    method.includes('lazybackup-instance')
      ? LOG_SECTION.transferInstance
      : method === 'rsync' || method.includes('rsync') || method.includes('local')
        ? LOG_SECTION.transferRsync
        : method === 'scp' || method.includes('scp')
          ? LOG_SECTION.transferScp
          : method === 'ssh' || method === 'push-ssh'
            ? LOG_SECTION.transferSsh
          : method.includes('docker')
            ? LOG_SECTION.transferDocker
            : method.includes('database')
              ? LOG_SECTION.transferDatabase
              : LOG_SECTION.transferRsync;

  const sections: string[] = [];

  if (preBackupLog) {
    sections.push(preBackupLog);
  }

  sections.push([transferHeader, '', transferLog].join('\n'));

  const warningsLog = buildUnsafeSymlinkLog(`${transferLog}\n${transferStderr}`);
  if (warningsLog) {
    sections.push(warningsLog);
  }

  if (fileRetentionLog) {
    sections.push(fileRetentionLog);
  }

  if (postBackupLog) {
    sections.push(postBackupLog);
  }

  return sections.join('\n\n');
}

export function buildFileRetentionLog(deletedFiles: string[]): string {
  if (deletedFiles.length === 0) {
    return '';
  }

  return [
    LOG_SECTION.fileRetention,
    '',
    `Deleted ${deletedFiles.length} file(s):`,
    ...deletedFiles.map((file) => `- ${file}`),
  ].join('\n');
}

export type BackupSkippedSymlinks = {
  source: 'rsync' | 's3' | null;
  count: number;
  /** Byte length of the skipped symlink targets (rsync counts them in Total file size). */
  targetBytes: number;
  /** How many `- name -> target` detail lines were found in the log. */
  detailLines: number;
};

/**
 * Parse the warning block `combineBackupLog` adds for symlinks omitted during
 * a path backup:
 *   WARNING: rsync skipped N symlink(s) that point outside the backed-up tree (--safe-links):
 *   - name -> target
 * or the S3 warning (`N symlink(s) were not uploaded ...`).
 */
export function parseBackupSkippedSymlinks(
  logOutput: string | null | undefined
): BackupSkippedSymlinks {
  const text = logOutput ?? '';
  const rsync = /WARNING: rsync skipped (\d+) symlink\(s\)[^\n]*\n?/.exec(text);
  if (rsync) {
    const count = Number(rsync[1]);
    const after = text.slice(rsync.index + rsync[0].length);
    let targetBytes = 0;
    let detailLines = 0;
    for (const line of after.split(/\r?\n/)) {
      if (!line.startsWith('- ')) break;
      detailLines += 1;
      const entry = line.slice(2);
      const arrow = entry.lastIndexOf(' -> ');
      if (arrow !== -1) {
        targetBytes += Buffer.byteLength(entry.slice(arrow + 4), 'utf8');
      }
    }
    return { source: 'rsync', count, targetBytes, detailLines };
  }
  const s3 = /WARNING: (\d+) symlink\(s\) were not uploaded/.exec(text);
  if (s3) {
    return { source: 's3', count: Number(s3[1]), targetBytes: 0, detailLines: 0 };
  }
  return { source: null, count: 0, targetBytes: 0, detailLines: 0 };
}

/** Transfer output line with the true total when not every skipped symlink is listed. */
export function skippedSymlinkTotalLine(count: number): string {
  return `skipped unsafe symlinks in total: ${count}`;
}

export const SYMLINK_TOTAL_RE = /^skipped unsafe symlinks in total: (\d+)$/;

export type UnsafeSymlinkWarning = { name: string; target: string };

/**
 * rsync --safe-links skips symlinks that point outside the transferred tree and
 * prints a line like:
 *   ignoring unsafe symlink "leak" -> "/etc/passwd"
 * It still exits 0, so without parsing these the backup reports a clean
 * success while silently dropping links.
 */
export function parseRsyncUnsafeSymlinkWarnings(text: string): UnsafeSymlinkWarning[] {
  const warnings: UnsafeSymlinkWarning[] = [];
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*ignoring unsafe symlink "(.*)"\s*(?:->|=>)\s*"(.*)"\s*$/.exec(line);
    if (match && match[1]) {
      warnings.push({ name: match[1], target: match[2] });
    }
  }
  return warnings;
}

/**
 * Warning block for the links a path backup leaves out. Absolute links are
 * always left out, even when they point inside the backed-up folder: at the
 * destination they would point at the original folder (or outside the restore
 * target), and a later run could be made to write through them.
 */
export function buildUnsafeSymlinkLog(transferOutput: string): string {
  const listed = parseRsyncUnsafeSymlinkWarnings(transferOutput);
  const total = transferOutput
    .split(/\r?\n/)
    .reduce((max, line) => Math.max(max, Number(SYMLINK_TOTAL_RE.exec(line)?.[1] ?? 0)), listed.length);
  const block = buildSymlinkWarningLog(
    listed,
    `rsync skipped ${total} symlink(s) that are not in this backup: their target is an absolute path or outside the backed-up folder (--safe-links). Use relative links inside the folder to keep them:`
  );
  return total > listed.length && block ? `${block}\n- … and ${total - listed.length} more` : block;
}

/** Warning block for symlinks rsync refused / S3 could not store. Empty when none. */
export function buildSymlinkWarningLog(skipped: UnsafeSymlinkWarning[], reason: string): string {
  if (skipped.length === 0) {
    return '';
  }
  return [
    LOG_SECTION.warnings,
    '',
    `WARNING: ${reason}`,
    ...skipped.map((link) => `- ${link.name} -> ${link.target}`),
  ].join('\n');
}

/** Warning lines to append to a transfer log for symlinks skipped by an S3 upload. */
export function buildSkippedSymlinkWarning(paths: string[]): string {
  if (paths.length === 0) {
    return '';
  }
  return [
    `WARNING: ${paths.length} symlink(s) were not uploaded because S3 cannot store symlinks:`,
    ...paths.map((p) => `- ${p}`),
  ].join('\n');
}

export function buildPeerRetentionLog(objectKeys: string[]): string {
  if (objectKeys.length === 0) {
    return '';
  }

  return [
    LOG_SECTION.fileRetention,
    '',
    `Queued ${objectKeys.length} object(s) for bro deletion:`,
    ...objectKeys.map((key) => `- ${key}`),
  ].join('\n');
}

export type ArchiveTransferStats = {
  fileCount: number;
  totalSize: number;
  transferredSize: number;
};

/**
 * Single-archive transfers (database dumps, volume tars, encrypted path archives,
 * instance/ Git packs) log `Size: N bytes` from landLocalFileArtifact. rsync stats
 * do not apply to them, so history would otherwise show 0 files / 0 B.
 */
export function parseArchiveTransferStats(stdout: string): ArchiveTransferStats | null {
  const match = /(?:^|\n)Size: (\d+) bytes(?:\n|$)/.exec(stdout);
  if (!match?.[1]) return null;
  const size = Number(match[1]);
  if (!Number.isSafeInteger(size) || size < 0) return null;
  return { fileCount: 1, totalSize: size, transferredSize: size };
}

/** Methods that land exactly one archive file (not an rsync directory tree). */
export function isArchiveTransferMethod(method: string): boolean {
  return (
    method.startsWith('docker') ||
    method.startsWith('database') ||
    method.startsWith('lazybackup-instance') ||
    method.startsWith('git-mirror') ||
    (method.startsWith('path-') &&
      (method.endsWith('-age') || method.includes('-dedup-')))
  );
}

export type SplitBackupLog = {
  preBackup?: string;
  transfer: string;
  fileRetention?: string;
  postBackup?: string;
  onFailure?: string;
};

/** Sections that may follow the transfer block, in the order they appear. */
const TAIL_LOG_SECTIONS = [
  { key: 'fileRetention', header: LOG_SECTION.fileRetention },
  { key: 'postBackup', header: LOG_SECTION.postBackup },
  { key: 'onFailure', header: LOG_SECTION.onFailure },
] as const;

export function splitBackupLog(logOutput: string): SplitBackupLog {
  const transferMatch = logOutput.match(TRANSFER_HEADER_RE);

  if (!transferMatch || transferMatch.index === undefined) {
    return { transfer: logOutput };
  }

  const transferStart = transferMatch.index;
  const transferHeaderEnd = transferStart + transferMatch[0].length;
  const afterTransfer = logOutput.slice(transferHeaderEnd);

  const tailSections = TAIL_LOG_SECTIONS.map((section) => ({
    ...section,
    index: afterTransfer.indexOf(section.header),
  }))
    .filter((section) => section.index !== -1)
    .sort((a, b) => a.index - b.index);

  const result: SplitBackupLog = {
    transfer: afterTransfer.slice(0, tailSections[0]?.index ?? afterTransfer.length).trim(),
  };

  tailSections.forEach((section, position) => {
    const bodyStart = section.index + section.header.length;
    const bodyEnd =
      position + 1 < tailSections.length
        ? tailSections[position + 1].index
        : afterTransfer.length;
    const body = afterTransfer.slice(bodyStart, bodyEnd).trim();
    if (body) result[section.key] = body;
  });

  if (!logOutput.includes(LOG_SECTION.preBackup)) {
    return result;
  }

  const preStart = logOutput.indexOf(LOG_SECTION.preBackup) + LOG_SECTION.preBackup.length;
  const preBackup = logOutput.slice(preStart, transferStart).trim();

  return {
    ...result,
    ...(preBackup ? { preBackup } : {}),
  };
}
