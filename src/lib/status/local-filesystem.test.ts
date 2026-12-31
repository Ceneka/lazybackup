import { afterEach, describe, expect, test } from 'bun:test'
import fs from 'fs/promises'
import os from 'os'
import path from 'path'
import {
  classifyLocalFilesystemType,
  localDestinationFilesystemKind,
  probeLocalFilesystemKind,
  resetLocalFilesystemCache,
} from './local-filesystem'

afterEach(() => {
  resetLocalFilesystemCache()
})

describe('classifyLocalFilesystemType', () => {
  test('recognizes local, network, FUSE and unknown types', () => {
    expect(classifyLocalFilesystemType(0xef53)).toBe('local')
    for (const magic of [0x6969, 0x517b, 0xff534d42, 0xfe534d42]) {
      expect(classifyLocalFilesystemType(magic)).toBe('network')
    }
    expect(classifyLocalFilesystemType(0x65735546)).toBe('fuse')
    expect(classifyLocalFilesystemType(undefined)).toBe('unknown')
    expect(classifyLocalFilesystemType(0)).toBe('unknown')
  })
})

describe('probeLocalFilesystemKind', () => {
  test('uses the existing ancestor directory for a not-yet-created path', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-status-fs-'))
    try {
      let seen = ''
      const kind = await probeLocalFilesystemKind(path.join(dir, 'missing', 'dest'), {
        statfn: async (target) => {
          seen = target
          return { type: 0x6969 }
        },
      })
      expect(seen).toBe(dir)
      expect(kind).toBe('network')
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  test('statfs failures and timeouts are unknown (exempt)', async () => {
    expect(
      await probeLocalFilesystemKind('/tmp/x', {
        statfn: async () => {
          throw new Error('dead mount')
        },
      })
    ).toBe('unknown')
    expect(
      await probeLocalFilesystemKind('/tmp/x', {
        statfn: () => new Promise(() => {}),
        timeoutMs: 20,
      })
    ).toBe('unknown')
  })
})

describe('localDestinationFilesystemKind cache', () => {
  test('caches and de-duplicates probes per path', async () => {
    let calls = 0
    let clock = 1000
    const probe = async () => {
      calls += 1
      await new Promise((resolve) => setTimeout(resolve, 5))
      return 'network' as const
    }
    const [a, b] = await Promise.all([
      localDestinationFilesystemKind('/mnt/share/a', {
        now: () => clock,
        cacheTtlMs: 100,
        probe,
      }),
      localDestinationFilesystemKind('/mnt/share/a', {
        now: () => clock,
        cacheTtlMs: 100,
        probe,
      }),
    ])
    expect(a).toBe('network')
    expect(b).toBe('network')
    expect(calls).toBe(1)

    expect(
      await localDestinationFilesystemKind('/mnt/share/a', {
        now: () => clock + 50,
        cacheTtlMs: 100,
        probe,
      })
    ).toBe('network')
    expect(calls).toBe(1)

    clock += 200
    await localDestinationFilesystemKind('/mnt/share/a', {
      now: () => clock,
      cacheTtlMs: 100,
      probe,
    })
    expect(calls).toBe(2)
  })

  test('reads a real local directory through statfs', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-status-fs-cache-'))
    try {
      const kind = await localDestinationFilesystemKind(dir)
      // On Linux this is a local filesystem; allow unknown on exotic hosts.
      expect(['local', 'unknown']).toContain(kind)
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })
})
