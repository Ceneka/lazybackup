import { describe, expect, test } from 'bun:test'
import { backupConfigSchema } from './schema'

const base = {
  name: 'Daily',
  sourceKind: 'server',
  serverId: 'srv1',
  sourceType: 'path',
  sourcePath: '/srv/app',
  destinationKind: 'local',
  destinationPath: '/backups/app',
  schedule: '0 2 * * *',
}

describe('backup_configs.successPingUrl', () => {
  test('accepts null, empty and valid ping URLs (with tags)', () => {
    expect(backupConfigSchema.parse(base).successPingUrl).toBeNull()
    expect(
      backupConfigSchema.parse({ ...base, successPingUrl: 'https://hc-ping.com/uuid' })
        .successPingUrl
    ).toBe('https://hc-ping.com/uuid')
    expect(
      backupConfigSchema.parse({
        ...base,
        successPingUrl: 'https://kuma.example.com/api/push/t?msg={{backupName}}',
      }).successPingUrl
    ).toContain('{{backupName}}')
    expect(
      backupConfigSchema.parse({ ...base, successPingUrl: '   ' }).successPingUrl
    ).toBeNull()
  })

  test('rejects invalid URL shapes', () => {
    for (const bad of ['javascript:alert(1)', 'not a url', 'ftp://x.example.com/ping']) {
      const result = backupConfigSchema.safeParse({ ...base, successPingUrl: bad })
      expect(result.success).toBe(false)
    }
  })
})
