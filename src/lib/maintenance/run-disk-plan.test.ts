import { describe, expect, test } from 'bun:test';
import {
  STREAM_TEMP_MIN_FREE_BYTES,
  archiveAbortNeeds,
  decideDiskAbort,
  destinationNeed,
  formatDiskAbortMessage,
  lastArchiveSizes,
  parseDiskPreflightMode,
  planLinkedCopyArchiveDiskUse,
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

describe('abort rule', () => {
  const archive = {
    totalSize: 10 * GIB,
    transferredSize: 10 * GIB,
    artifactSize: 8 * GIB,
    artifactPath: '/backups/app/app.sql.gz.age',
  };
  const needsFor = (shape: Partial<RunDiskShape>, last: Parameters<typeof archiveAbortNeeds>[1] = archive) =>
    archiveAbortNeeds(planRunDiskUse({ ...base, ...shape }), last, {
      localDestination: (shape.destinationKind ?? base.destinationKind) === 'local',
    });

  type AbortRow = [string, Partial<RunDiskShape>, { temp: number | null; destination: number | null }];
  const abortRows: AbortRow[] = [
    // --- qualifying: whole archive staged in the temp dir ---
    ['postgres → S3 stages its archive', { ...db, sourceKind: 'server', destinationKind: 's3' }, { temp: 10 * GIB, destination: null }],
    ['volume → server stages its archive', { ...vol, destinationKind: 'server' }, { temp: 10 * GIB, destination: null }],
    ['postgres → peer stages its archive', { ...db, destinationKind: 'peer' }, { temp: 10 * GIB, destination: null }],
    ['Git → S3 stages its archive', { sourceType: 'git_repo', sourceKind: 'git', destinationKind: 's3' }, { temp: 10 * GIB, destination: null }],
    ['instance → S3 stages its archive', { sourceType: 'lazybackup_instance', destinationKind: 's3' }, { temp: 10 * GIB, destination: null }],
    ['encrypted path → S3 stages its archive', { sourceKind: 'server', destinationKind: 's3', encrypted: true }, { temp: 10 * GIB, destination: null }],
    ['dedup forced stage stages its archive', { ...db, destinationKind: 's3', dedup: true, dedupArchiveStaging: 'stage' }, { temp: 10 * GIB, destination: null }],
    // --- qualifying: plain archive at a local destination ---
    ['volume → local plain (in place)', { ...vol, sourceKind: 'server' }, { temp: null, destination: 8 * GIB }],
    ['postgres → local encrypted (both)', { ...db, encrypted: true }, { temp: 10 * GIB, destination: 8 * GIB }],
    ['Git → local (both)', { sourceType: 'git_repo', sourceKind: 'git' }, { temp: 10 * GIB, destination: 8 * GIB }],
    ['local SQLite → local: destination archive only, never the snapshot', { ...sqlite }, { temp: null, destination: 8 * GIB }],
    // --- never abort ---
    ['dedup stream → S3', { ...db, destinationKind: 's3', dedup: true }, { temp: null, destination: null }],
    ['dedup stream → local', { ...db, dedup: true }, { temp: null, destination: null }],
    ['dedup forced stage → local: temp only, dedup destination never', { ...db, dedup: true, dedupArchiveStaging: 'stage' }, { temp: 10 * GIB, destination: null }],
    ['dedup local SQLite snapshot', { ...sqlite, dedup: true, destinationKind: 's3' }, { temp: null, destination: null }],
    ['plain rsync tree local → local', {}, { temp: null, destination: null }],
    ['path relay server → server', { sourceKind: 'server', destinationKind: 'server' }, { temp: null, destination: null }],
    ['path pull server → S3', { sourceKind: 'server', destinationKind: 's3' }, { temp: null, destination: null }],
    ['S3 tree download → server', { sourceKind: 's3', destinationKind: 'server' }, { temp: null, destination: null }],
  ];
  for (const [name, shape, expected] of abortRows) {
    test(name, () => {
      expect(needsFor(shape)).toEqual(expected);
    });
  }

  test('first run, or a last run that was a tree, never aborts', () => {
    const shape = { ...db, encrypted: true };
    expect(needsFor(shape, null)).toEqual({ temp: null, destination: null });
    expect(
      needsFor(shape, { totalSize: 10 * GIB, transferredSize: GIB, artifactPath: '/backups/tree' })
    ).toEqual({ temp: null, destination: null });
    expect(needsFor(shape, { totalSize: 10 * GIB })).toEqual({ temp: null, destination: null });
  });

  test('archive sizes: artifactSize at the destination, totalSize staged; manifests use totalSize', () => {
    expect(lastArchiveSizes(archive)).toEqual({ staged: 10 * GIB, landed: 8 * GIB });
    expect(lastArchiveSizes({ ...archive, artifactSize: null })).toEqual({
      staged: 10 * GIB,
      landed: 10 * GIB,
    });
    expect(
      lastArchiveSizes({ ...archive, artifactSize: 10 * MIB, artifactPath: '/b/app.sql.gz.chunks.json' })
    ).toEqual({ staged: 10 * GIB, landed: 10 * GIB });
  });

  const tmp = (freeBytes: number) => ({ path: '/tmp', freeBytes });
  const dest = (freeBytes: number) => ({ path: '/backups', freeBytes });

  test('1× threshold per filesystem', () => {
    const needs = { temp: 10 * GIB, destination: null };
    expect(
      decideDiskAbort({ needs, temp: tmp(10 * GIB), destination: null, sameDevice: null, mode: 'abort' })
    ).toBeNull();
    expect(
      decideDiskAbort({ needs, temp: tmp(10 * GIB - 1), destination: null, sameDevice: null, mode: 'abort' })
    ).toEqual({ target: 'temp', path: '/tmp', freeBytes: 10 * GIB - 1, needBytes: 10 * GIB });
  });

  test('shared filesystem sums both archives; unknown device checks each side alone', () => {
    const needs = { temp: 10 * GIB, destination: 8 * GIB };
    const input = { needs, temp: tmp(15 * GIB), destination: dest(15 * GIB), mode: 'abort' as const };
    expect(decideDiskAbort({ ...input, sameDevice: true })).toEqual({
      target: 'shared',
      path: '/tmp',
      freeBytes: 15 * GIB,
      needBytes: 18 * GIB,
    });
    expect(decideDiskAbort({ ...input, sameDevice: false })).toBeNull();
    expect(decideDiskAbort({ ...input, sameDevice: null })).toBeNull();
    expect(
      decideDiskAbort({ ...input, destination: dest(7 * GIB), sameDevice: false })
    ).toMatchObject({ target: 'destination', needBytes: 8 * GIB });
  });

  test('unknown free space and warn mode never abort', () => {
    const needs = { temp: 10 * GIB, destination: 8 * GIB };
    expect(
      decideDiskAbort({ needs, temp: null, destination: null, sameDevice: null, mode: 'abort' })
    ).toBeNull();
    expect(
      decideDiskAbort({ needs, temp: tmp(1), destination: dest(1), sameDevice: true, mode: 'warn' })
    ).toBeNull();
  });

  test('DISK_PREFLIGHT parsing: only `warn` turns the abort off', () => {
    expect(parseDiskPreflightMode(undefined)).toBe('abort');
    expect(parseDiskPreflightMode('')).toBe('abort');
    expect(parseDiskPreflightMode('abort')).toBe('abort');
    expect(parseDiskPreflightMode(' WARN ')).toBe('warn');
    expect(parseDiskPreflightMode('off')).toBe('abort');
  });

  test('messages name what, where, free vs needed and the fix', () => {
    const plan = stage('archive', 'archive');
    const needs = { temp: 10 * GIB, destination: 8 * GIB };
    const temp = formatDiskAbortMessage(
      { target: 'temp', path: '/tmp', freeBytes: 4 * GIB, needBytes: 10 * GIB },
      plan,
      needs
    );
    expect(temp).toBe(
      'Not enough disk space to start this run: /tmp (temp dir) has 4 GB free, but the archive this run stages there needs about 10 GB (the size of the last archive). Free space there, point TMPDIR at a larger disk (see docs/configuration.md), or enable deduplicated storage (it streams without a temporary archive). Set DISK_PREFLIGHT=warn to only warn.'
    );
    const destination = formatDiskAbortMessage(
      { target: 'destination', path: '/backups', freeBytes: 4 * GIB, needBytes: 8 * GIB },
      plan,
      needs
    );
    expect(destination).toContain('/backups (destination) has 4 GB free');
    expect(destination).toContain('tighten retention');
    expect(destination).not.toContain('TMPDIR');
    const shared = formatDiskAbortMessage(
      { target: 'shared', path: '/', freeBytes: 15 * GIB, needBytes: 18 * GIB },
      plan,
      needs
    );
    expect(shared).toContain('share this disk and need 18 GB together: 10 GB for the archive this run stages there + 8 GB');
    const instance = formatDiskAbortMessage(
      { target: 'temp', path: '/tmp', freeBytes: GIB, needBytes: 2 * GIB },
      stage('instance', 'archive'),
      needs
    );
    expect(instance).not.toContain('deduplicated');
    const forcedStage = formatDiskAbortMessage(
      { target: 'temp', path: '/tmp', freeBytes: GIB, needBytes: 2 * GIB },
      stage('dedup-stage', 'dedup'),
      needs
    );
    expect(forcedStage).toContain('unset DEDUP_ARCHIVE_STAGING');
  });
});

describe('planLinkedCopyArchiveDiskUse', () => {
  const copy = {
    parentDestinationKind: 'local' as const,
    parentArtifactPath: '/backups/db/app.sql.gz',
    parentDedup: false,
    copyDestinationKind: 'local' as const,
    copyDedup: false,
    copyEncrypted: false,
  };
  test('a plain local parent archive is used in place', () => {
    expect(planLinkedCopyArchiveDiskUse(copy)).toEqual(none('archive'));
    expect(planLinkedCopyArchiveDiskUse({ ...copy, copyDedup: true })).toEqual(stream());
  });
  test('remote, encrypted or deduplicated parents stage in the temp dir', () => {
    const staged = stage('linked-copy', 'archive');
    expect(planLinkedCopyArchiveDiskUse({ ...copy, parentDestinationKind: 's3' })).toEqual(staged);
    expect(
      planLinkedCopyArchiveDiskUse({ ...copy, parentArtifactPath: '/backups/db/app.sql.gz.age' })
    ).toEqual(staged);
    expect(
      planLinkedCopyArchiveDiskUse({
        ...copy,
        parentDedup: true,
        parentArtifactPath: '/backups/db/app.sql.gz.chunks.json',
      })
    ).toEqual(staged);
    expect(planLinkedCopyArchiveDiskUse({ ...copy, copyEncrypted: true })).toEqual(staged);
    expect(planLinkedCopyArchiveDiskUse({ ...copy, copyDestinationKind: 'peer' })).toEqual(staged);
  });
  test('dedup → dedup streams unless staging is forced', () => {
    const dedup = {
      ...copy,
      parentDedup: true,
      parentArtifactPath: '/backups/db/app.sql.gz.chunks.json',
      copyDedup: true,
    };
    expect(planLinkedCopyArchiveDiskUse(dedup)).toEqual(stream());
    expect(planLinkedCopyArchiveDiskUse({ ...dedup, dedupArchiveStaging: 'stage' })).toEqual(
      stage('linked-copy', 'dedup')
    );
  });
  test('a staged parent archive aborts on totalSize; a dedup copy destination never does', () => {
    const last = { totalSize: 10 * GIB, artifactSize: 10 * GIB, artifactPath: 's3://b/app.sql.gz' };
    const staged = planLinkedCopyArchiveDiskUse({ ...copy, parentDestinationKind: 's3' });
    expect(archiveAbortNeeds(staged, last, { localDestination: true })).toEqual({
      temp: 10 * GIB,
      destination: 10 * GIB,
    });
    const dedupCopy = planLinkedCopyArchiveDiskUse({ ...copy, parentDestinationKind: 's3', copyDedup: true });
    expect(archiveAbortNeeds(dedupCopy, last, { localDestination: true })).toEqual({
      temp: 10 * GIB,
      destination: null,
    });
  });
});
