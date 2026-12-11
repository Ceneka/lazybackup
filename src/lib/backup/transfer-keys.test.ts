import { describe, expect, test } from 'bun:test'
import {
  jobTransfersThroughServer,
  passwordOnlyTransferError,
} from './transfer-keys'

const SOURCE_TYPES = [
  'path',
  'docker_volume',
  'database',
  'git_repo',
  'lazybackup_instance',
] as const
const DESTINATIONS = ['local', 'server', 's3', 'peer'] as const

describe('jobTransfersThroughServer', () => {
  test('any server source needs a key, whatever the source type or destination', () => {
    for (const sourceType of SOURCE_TYPES) {
      for (const destinationKind of DESTINATIONS) {
        expect(
          jobTransfersThroughServer({ sourceKind: 'server', destinationKind })
        ).toBe(true)
      }
    }
  })

  test('any server destination needs a key, whatever the source kind or type', () => {
    for (const sourceKind of ['local', 'server', 's3', 'git'] as const) {
      expect(
        jobTransfersThroughServer({ sourceKind, destinationKind: 'server' })
      ).toBe(true)
    }
  })

  test('local, S3, and peer to non-server destinations move no data over SSH', () => {
    for (const sourceKind of ['local', 's3', 'git'] as const) {
      for (const destinationKind of ['local', 's3', 'peer'] as const) {
        expect(jobTransfersThroughServer({ sourceKind, destinationKind })).toBe(
          false
        )
      }
    }
  })

  test('missing kinds default to no server endpoint', () => {
    expect(jobTransfersThroughServer({})).toBe(false)
    expect(jobTransfersThroughServer({ destinationKind: 'local' })).toBe(false)
  })
})

describe('passwordOnlyTransferError', () => {
  test('null when every server uses a key', () => {
    expect(
      passwordOnlyTransferError([
        { name: 'Prod', authType: 'key' },
        { name: 'Offsite', authType: 'key' },
      ])
    ).toBeNull()
  })

  test('names the password-only server and how to fix it', () => {
    const message = passwordOnlyTransferError([
      { name: 'Prod', authType: 'key' },
      { name: 'Legacy', authType: 'password' },
    ])
    expect(message).toContain('"Legacy" uses password login')
    expect(message).not.toContain('Prod')
    expect(message).toContain('"Switch to SSH key"')
  })

  test('lists several password-only servers', () => {
    const message = passwordOnlyTransferError([
      { name: 'Prod', authType: 'password' },
      { name: 'Legacy', authType: 'password' },
    ])
    expect(message).toContain('"Prod", "Legacy" use password login')
  })
})
