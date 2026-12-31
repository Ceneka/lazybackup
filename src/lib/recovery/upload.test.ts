import { describe, expect, test } from 'bun:test';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { RecoveryError } from './errors';
import {
  receiveRecoveryUpload,
  validateRecoveryUploadName,
} from './upload';

function streamOf(chunks: Buffer[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(new Uint8Array(chunk));
      controller.close();
    },
  });
}

function statfsFree(freeBytes: number) {
  return async () => ({ bavail: freeBytes, bsize: 1, blocks: freeBytes + 1 });
}

describe('validateRecoveryUploadName', () => {
  test('accepts .tar.gz and .tar.gz.age names', () => {
    expect(validateRecoveryUploadName('lazybackup-instance-2026-01-01.tar.gz')).toBe(
      'lazybackup-instance-2026-01-01.tar.gz'
    );
    expect(validateRecoveryUploadName('lazybackup-instance-x.tar.gz.age')).toBe(
      'lazybackup-instance-x.tar.gz.age'
    );
  });

  test('rejects other files and path separators', () => {
    expect(() => validateRecoveryUploadName('backup.zip')).toThrow(/\.tar\.gz/);
    expect(() => validateRecoveryUploadName('../evil.tar.gz')).toThrow(/not valid/);
    expect(() => validateRecoveryUploadName('a/b.tar.gz')).toThrow(/not valid/);
  });
});

describe('receiveRecoveryUpload', () => {
  test('streams the body to a 0600 file', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-upload-'));
    try {
      const localPath = path.join(dir, 'lazybackup-instance-a.tar.gz');
      const { sizeBytes } = await receiveRecoveryUpload({
        body: streamOf([Buffer.from('hello '), Buffer.from('world')]),
        localPath,
        directory: dir,
        contentLength: 11,
        statfn: statfsFree(100 * 1024 * 1024),
      });
      expect(sizeBytes).toBe(11);
      expect(await fs.readFile(localPath, 'utf8')).toBe('hello world');
      expect((await fs.stat(localPath)).mode & 0o777).toBe(0o600);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test('refuses an upload larger than the free space and writes nothing', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-upload-'));
    try {
      const localPath = path.join(dir, 'lazybackup-instance-a.tar.gz');
      const error = await receiveRecoveryUpload({
        body: streamOf([Buffer.alloc(4096)]),
        localPath,
        directory: dir,
        contentLength: 4096,
        statfn: statfsFree(100),
      }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(RecoveryError);
      expect((error as RecoveryError).status).toBe(507);
      expect((error as Error).message).toContain('Not enough free disk space');
      await expect(fs.access(localPath)).rejects.toThrow();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test('works when Content-Length is unknown', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-upload-'));
    try {
      const localPath = path.join(dir, 'lazybackup-instance-b.tar.gz.age');
      const { sizeBytes } = await receiveRecoveryUpload({
        body: streamOf([Buffer.from('abc'), Buffer.from('def')]),
        localPath,
        directory: dir,
        contentLength: null,
        statfn: statfsFree(100 * 1024 * 1024),
      });
      expect(sizeBytes).toBe(6);
      expect(await fs.readFile(localPath, 'utf8')).toBe('abcdef');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test('stops promptly when aborted while waiting for the next body chunk', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-upload-'));
    try {
      const localPath = path.join(dir, 'slow.tar.gz');
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2, 3]));
        },
      });
      const abort = new AbortController();
      setTimeout(() => abort.abort(), 20);
      const error = await receiveRecoveryUpload({
        body,
        localPath,
        directory: dir,
        contentLength: null,
        signal: abort.signal,
        statfn: statfsFree(100 * 1024 * 1024),
      }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(RecoveryError);
      expect((error as Error).message).toContain('cancelled');
      await expect(fs.access(localPath)).rejects.toThrow();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }, 5_000);

  test('refuses an empty upload and removes the file', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-upload-'));
    try {
      const localPath = path.join(dir, 'empty.tar.gz');
      await expect(
        receiveRecoveryUpload({
          body: streamOf([]),
          localPath,
          directory: dir,
          contentLength: null,
          statfn: statfsFree(100 * 1024 * 1024),
        })
      ).rejects.toThrow(/empty/);
      await expect(fs.access(localPath)).rejects.toThrow();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
