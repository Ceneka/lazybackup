import { describe, expect, test } from 'bun:test';
import {
  STREAM_TEMP_MIN_FREE_BYTES,
  destinationNeed,
  formatDestinationLowDiskLine,
  formatSharedLowDiskLine,
  formatTempLowDiskLine,
  planRunDiskUse,
  tempDirNeed,
  type RunDiskPlan,
  type RunDiskShape,
} from './run-disk-plan';

const GIB = 1024 * 1024 * 1024;
const MIB = 1024 * 1024;

type Row = [string, Partial<RunDiskShape>, RunDiskPlan];

const base: RunDiskShape = {
  sourceType: 'path',
  sourceKind: 'local',
  destinationKind: 'local',
  dedup: false,
  encrypted: false,
  dedupArchiveStaging: 'auto',
};

const stream = (destination: RunDiskPlan['destination'] = 'dedup'): RunDiskPlan => ({
  temp: 'stream',
  destination,
});
const none = (destination: RunDiskPlan['destination']): RunDiskPlan => ({ temp: 'none', destination });
const stage = (
  kind: NonNullable<RunDiskPlan['stage']>,
  destination: RunDiskPlan['destination']
): RunDiskPlan => ({ temp: 'stage', stage: kind, destination });

const db = { sourceType: 'database', dbEngine: 'postgres' } as const;
const sqlite = { sourceType: 'database', dbEngine: 'sqlite' } as const;
const vol = { sourceType: 'docker_volume' } as const;

const rows: Row[] = [
  // --- dedup ---
  ['dedup volume (server, auto)', { ...vol, sourceKind: 'server', dedup: true }, stream()],
  ['dedup volume (local, stream)', { ...vol, dedup: true, dedupArchiveStaging: 'stream' }, stream()],
  ['dedup volume (stage)', { ...vol, dedup: true, dedupArchiveStaging: 'stage' }, stage('dedup-stage', 'dedup')],
  ['dedup postgres → S3 (auto)', { ...db, sourceKind: 'server', destinationKind: 's3', dedup: true }, stream()],
  ['dedup postgres encrypted → peer', { ...db, sourceKind: 'server', destinationKind: 'peer', dedup: true, encrypted: true }, stream()],
  ['dedup postgres (stage)', { ...db, dedup: true, dedupArchiveStaging: 'stage' }, stage('dedup-stage', 'dedup')],
  ['dedup local SQLite', { ...sqlite, dedup: true }, stage('sqlite-snapshot', 'dedup')],
  ['dedup remote SQLite', { ...sqlite, sourceKind: 'server', dedup: true }, stream()],
  ['dedup path local → local', { dedup: true }, stream()],
  ['dedup path server → server', { sourceKind: 'server', destinationKind: 'server', dedup: true }, stream()],
  ['dedup path S3 → local', { sourceKind: 's3', dedup: true }, stream()],
  ['dedup path S3 linked copy', { sourceKind: 's3', dedup: true, linkedCopy: true }, stage('s3-download', 'dedup')],
  ['dedup path local linked copy', { dedup: true, linkedCopy: true }, stream()],
  ['dedup Git → S3', { sourceType: 'git_repo', sourceKind: 'git', destinationKind: 's3', dedup: true }, stream()],
  // --- non-dedup volume / database ---
  ['volume → local plain', { ...vol, sourceKind: 'server' }, none('archive')],
  ['postgres → local plain', { ...db }, none('archive')],
  ['postgres → local encrypted', { ...db, encrypted: true }, stage('archive', 'archive')],
  ['volume → server', { ...vol, destinationKind: 'server' }, stage('archive', 'archive')],
  ['postgres → S3', { ...db, sourceKind: 'server', destinationKind: 's3' }, stage('archive', 'archive')],
  ['postgres → peer (forced encryption)', { ...db, destinationKind: 'peer' }, stage('archive', 'archive')],
  ['local SQLite → local plain', { ...sqlite }, stage('sqlite-snapshot', 'archive')],
  ['remote SQLite → local plain', { ...sqlite, sourceKind: 'server' }, none('archive')],
  ['remote SQLite → S3', { ...sqlite, sourceKind: 'server', destinationKind: 's3' }, stage('archive', 'archive')],
  // --- Git / instance ---
  ['Git → local', { sourceType: 'git_repo', sourceKind: 'git' }, stage('git', 'archive')],
  ['instance → local', { sourceType: 'lazybackup_instance' }, stage('instance', 'archive')],
  ['instance → peer', { sourceType: 'lazybackup_instance', destinationKind: 'peer' }, stage('instance', 'archive')],
  // --- non-dedup path ---
  ['path local → local', {}, none('tree')],
  ['path server → local', { sourceKind: 'server' }, none('tree')],
  ['path local → server', { destinationKind: 'server' }, none('tree')],
  ['path local → S3', { destinationKind: 's3' }, none('tree')],
  ['path server → server', { sourceKind: 'server', destinationKind: 'server' }, stage('relay', 'tree')],
  ['path server → S3', { sourceKind: 'server', destinationKind: 's3' }, stage('pull', 'tree')],
  ['path S3 → local', { sourceKind: 's3' }, none('tree')],
  ['path S3 → server', { sourceKind: 's3', destinationKind: 'server' }, stage('s3-download', 'tree')],
  ['path S3 → S3', { sourceKind: 's3', destinationKind: 's3' }, stage('s3-download', 'tree')],
  ['path local encrypted → local', { encrypted: true }, stage('archive', 'archive')],
  ['path server encrypted → S3', { sourceKind: 'server', destinationKind: 's3', encrypted: true }, stage('archive', 'archive')],
  ['path S3 encrypted → local', { sourceKind: 's3', encrypted: true }, stage('s3-download', 'archive')],
  ['path local → peer (forced encryption)', { destinationKind: 'peer' }, stage('archive', 'archive')],
  ['path server → peer', { sourceKind: 'server', destinationKind: 'peer' }, stage('archive', 'archive')],
];

describe('planRunDiskUse', () => {
  for (const [name, shape, expected] of rows) {
    test(name, () => {
      expect(planRunDiskUse({ ...base, ...shape })).toEqual(expected);
    });
  }
});

describe('tempDirNeed', () => {
  test('none uses no temp dir', () => {
    expect(tempDirNeed(none('tree'), { totalSize: 100 * GIB })).toBeNull();
  });

  test('stream only needs room for packs in flight, whatever the run size', () => {
    const need = tempDirNeed(stream(), { totalSize: 100 * GIB });
    expect(need).toEqual({ bytes: STREAM_TEMP_MIN_FREE_BYTES, basis: '' });
    expect(STREAM_TEMP_MIN_FREE_BYTES).toBe(256 * MIB);
  });

  test('stage keeps max(1 GiB, 2 × last totalSize)', () => {
    expect(tempDirNeed(stage('archive', 'archive'), null)!.bytes).toBe(GIB);
    expect(tempDirNeed(stage('archive', 'archive'), { totalSize: 100 * MIB })!.bytes).toBe(GIB);
    const big = tempDirNeed(stage('archive', 'archive'), { totalSize: 3 * GIB })!;
    expect(big.bytes).toBe(6 * GIB);
    expect(big.basis).toBe('2× the last successful run (3 GB)');
  });

  test('a local SQLite snapshot adds the database file size', () => {
    const plan = stage('sqlite-snapshot', 'archive');
    const need = tempDirNeed(plan, { totalSize: 1 * GIB }, { sqliteSnapshotBytes: 5 * GIB })!;
    expect(need.bytes).toBe(6 * GIB);
    expect(need.basis).toBe('the database file (5 GB) + the last archive (1 GB)');
    // A small database keeps the regular floor.
    expect(
      tempDirNeed(plan, { totalSize: 10 * MIB }, { sqliteSnapshotBytes: 20 * MIB })!.bytes
    ).toBe(GIB);
    // Unknown file size: regular rule.
    expect(tempDirNeed(plan, { totalSize: 3 * GIB })!.bytes).toBe(6 * GIB);
  });
});

describe('destinationNeed', () => {
  test('dedup grows by the new unique data (artifactSize), falling back to totalSize', () => {
    const plan = stream('dedup');
    const fromArtifact = destinationNeed(plan, { totalSize: 100 * GIB, artifactSize: 2 * GIB });
    expect(fromArtifact.bytes).toBe(4 * GIB);
    expect(fromArtifact.basis).toBe("2× the last run's new deduplicated data (2 GB)");
    expect(destinationNeed(plan, { totalSize: 100 * GIB, artifactSize: 10 * MIB }).bytes).toBe(GIB);
    expect(destinationNeed(plan, { totalSize: 3 * GIB, artifactSize: null }).bytes).toBe(6 * GIB);
  });

  test('plain path trees grow by the changed bytes (transferredSize)', () => {
    const plan = none('tree');
    const changed = destinationNeed(plan, { totalSize: 500 * GIB, transferredSize: 2 * GIB });
    expect(changed.bytes).toBe(4 * GIB);
    expect(changed.basis).toBe("2× the last run's changed files (2 GB)");
    // Nothing changed last time: the 1 GiB floor, not 2 × the tree.
    expect(destinationNeed(plan, { totalSize: 500 * GIB, transferredSize: 0 }).bytes).toBe(GIB);
    expect(destinationNeed(plan, { totalSize: 3 * GIB, transferredSize: null }).bytes).toBe(6 * GIB);
  });

  test('archives keep the existing rule; no history means the 1 GiB floor', () => {
    expect(destinationNeed(none('archive'), { totalSize: 3 * GIB }).bytes).toBe(6 * GIB);
    const empty = destinationNeed(none('archive'), null);
    expect(empty).toEqual({ bytes: GIB, basis: 'the 1 GB minimum reserve' });
  });
});

describe('Low disk space lines', () => {
  test('stage line says what the space is for and how to fix it', () => {
    const plan = stage('archive', 'archive');
    expect(
      formatTempLowDiskLine({
        path: '/tmp',
        freeBytes: 5 * GIB,
        need: tempDirNeed(plan, { totalSize: 9.3 * GIB })!,
        plan,
      })
    ).toBe(
      'Low disk space: /tmp has 5 GB free, below 18.6 GB (2× the last successful run (9.3 GB)); this run stages its archive there before uploading. Point TMPDIR at a larger disk or enable deduplicated storage.'
    );
  });

  test('stream line names the pack budget', () => {
    const plan = stream();
    expect(
      formatTempLowDiskLine({
        path: '/tmp',
        freeBytes: 100 * MIB,
        need: tempDirNeed(plan, null)!,
        plan,
      })
    ).toBe(
      'Low disk space: /tmp has 100 MB free, below 256 MB; this deduplicated run keeps the packs it is uploading there (up to 192 MB). Point TMPDIR at a larger disk.'
    );
  });

  test('SQLite snapshot and destination lines', () => {
    const plan = stage('sqlite-snapshot', 'archive');
    expect(
      formatTempLowDiskLine({
        path: '/tmp',
        freeBytes: GIB,
        need: tempDirNeed(plan, { totalSize: GIB }, { sqliteSnapshotBytes: 4 * GIB })!,
        plan,
      })
    ).toContain('this run writes a SQLite snapshot there first. Point TMPDIR at a larger disk.');
    expect(
      formatDestinationLowDiskLine({
        path: '/backups/app',
        freeBytes: GIB / 2,
        need: destinationNeed(none('tree'), { transferredSize: 2 * GIB }),
      })
    ).toBe(
      "Low disk space: /backups/app has 512 MB free, below 4 GB (2× the last run's changed files (2 GB)); the destination needs room for the new data of this run. Free space there or tighten retention."
    );
  });

  test('shared filesystem line sums both needs', () => {
    const plan = stage('archive', 'archive');
    const line = formatSharedLowDiskLine({
      path: '/data',
      freeBytes: 2 * GIB,
      temp: tempDirNeed(plan, { totalSize: GIB })!,
      destination: destinationNeed(plan, { totalSize: GIB }),
      plan,
    });
    expect(line.startsWith('Low disk space: /data has 2 GB free, below 4 GB (')).toBe(true);
    expect(line).toContain('temp dir and destination share this disk');
    expect(line.split('\n')).toHaveLength(1);
  });
});
