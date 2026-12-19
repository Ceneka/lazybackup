import { describe, expect, test } from 'bun:test';
import {
  chooseDedupArchiveMode,
  dedupStagingRequiredBytes,
  parseDedupArchiveStaging,
} from './dedup-archive-mode';

const GIB = 1024 * 1024 * 1024;
const base = { tmpDir: '/tmp', what: 'dump' };

describe('parseDedupArchiveStaging', () => {
  test('accepts stream/stage case-insensitively, anything else is auto', () => {
    expect(parseDedupArchiveStaging('stream')).toBe('stream');
    expect(parseDedupArchiveStaging(' STAGE ')).toBe('stage');
    expect(parseDedupArchiveStaging('auto')).toBe('auto');
    expect(parseDedupArchiveStaging('')).toBe('auto');
    expect(parseDedupArchiveStaging(undefined)).toBe('auto');
    expect(parseDedupArchiveStaging('yes')).toBe('auto');
  });
});

describe('dedupStagingRequiredBytes', () => {
  test('is max(2 × estimate, estimate + 1 GiB)', () => {
    expect(dedupStagingRequiredBytes(100 * 1024 * 1024)).toBe(100 * 1024 * 1024 + GIB);
    expect(dedupStagingRequiredBytes(5 * GIB)).toBe(10 * GIB);
    expect(dedupStagingRequiredBytes(GIB)).toBe(2 * GIB);
  });
});

describe('chooseDedupArchiveMode', () => {
  test('first run (no estimate) streams', () => {
    const decision = chooseDedupArchiveMode({
      ...base,
      setting: 'auto',
      tmpFreeBytes: 500 * GIB,
      estimateBytes: null,
    });
    expect(decision.mode).toBe('stream');
    expect(decision.logLine).toContain('streaming the dump into chunks (no temporary archive');
    expect(decision.logLine).toContain('no size estimate');
  });

  test('stages only when the temp dir holds max(2×, +1 GiB)', () => {
    const estimate = 3 * GIB;
    const enough = chooseDedupArchiveMode({
      ...base,
      setting: 'auto',
      tmpFreeBytes: 6 * GIB,
      estimateBytes: estimate,
    });
    expect(enough.mode).toBe('stage');
    expect(enough.logLine).toBe(
      'Deduplicated landing: staging the dump in /tmp first (/tmp free 6 GB ≥ 6 GB needed)'
    );

    const tight = chooseDedupArchiveMode({
      ...base,
      setting: 'auto',
      tmpFreeBytes: 6 * GIB - 1,
      estimateBytes: estimate,
    });
    expect(tight.mode).toBe('stream');
    expect(tight.logLine).toContain('/tmp free 6 GB < 6 GB needed');
  });

  test('small estimates still need the 1 GiB reserve on top', () => {
    const decision = chooseDedupArchiveMode({
      ...base,
      setting: 'auto',
      tmpFreeBytes: GIB,
      estimateBytes: 10 * 1024 * 1024,
    });
    expect(decision.mode).toBe('stream');
  });

  test('unknown free space streams', () => {
    const decision = chooseDedupArchiveMode({
      ...base,
      setting: 'auto',
      tmpFreeBytes: null,
      estimateBytes: GIB,
    });
    expect(decision.mode).toBe('stream');
    expect(decision.reason).toContain('free space unknown');
  });

  test('env override wins and is named in the log line', () => {
    const forcedStage = chooseDedupArchiveMode({
      ...base,
      what: 'volume archive',
      setting: 'stage',
      tmpFreeBytes: 1,
      estimateBytes: 100 * GIB,
    });
    expect(forcedStage.mode).toBe('stage');
    expect(forcedStage.logLine).toContain('staging the volume archive in /tmp first');
    expect(forcedStage.logLine).toContain('DEDUP_ARCHIVE_STAGING=stage');

    const forcedStream = chooseDedupArchiveMode({
      ...base,
      setting: 'stream',
      tmpFreeBytes: 500 * GIB,
      estimateBytes: GIB,
    });
    expect(forcedStream.mode).toBe('stream');
    expect(forcedStream.logLine).toContain('DEDUP_ARCHIVE_STAGING=stream');
  });
});
