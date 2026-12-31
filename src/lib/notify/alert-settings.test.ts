import { describe, expect, test } from 'bun:test'
import {
  DEFAULT_INSTANCE_NAME,
  parseBooleanSetting,
  parsePublicUrlOrigin,
  resolveInstanceName,
  resolvePublicOrigin,
  validateInstanceName,
  validatePublicUrlSetting,
} from './settings'
import {
  WEBHOOK_TAG_KEYS,
  SUCCESS_PING_TAG_KEYS,
  WEBHOOK_PRESETS,
  SUCCESS_PING_PRESETS,
} from './presets'
import {
  buildBackupFailedPayload,
  payloadToTags,
  withPayloadDefaults,
} from './failure-webhook'
import { buildNotificationUrl } from './context'

describe('publicUrl setting', () => {
  test('accepts only http(s) origins', () => {
    expect(parsePublicUrlOrigin('')).toEqual({ ok: true, origin: null })
    expect(parsePublicUrlOrigin(' https://backup.example.com/ ')).toEqual({
      ok: true,
      origin: 'https://backup.example.com',
    })
    expect(parsePublicUrlOrigin('http://192.168.1.5:8080')).toEqual({
      ok: true,
      origin: 'http://192.168.1.5:8080',
    })
    for (const bad of [
      'backup.example.com',
      'ftp://backup.example.com',
      'https://backup.example.com/path',
      'https://backup.example.com/?x=1',
      'https://user:pass@backup.example.com',
    ]) {
      expect(parsePublicUrlOrigin(bad).ok).toBe(false)
      expect(validatePublicUrlSetting(bad)).toContain('publicUrl')
    }
    expect(validatePublicUrlSetting('https://backup.example.com')).toBeNull()
  })

  test('setting wins over AUTH_PUBLIC_URL, invalid falls back, no link is null', () => {
    expect(
      resolvePublicOrigin('https://setting.example.com', 'https://env.example.com')
    ).toBe('https://setting.example.com')
    expect(resolvePublicOrigin('', 'https://env.example.com')).toBe('https://env.example.com')
    expect(resolvePublicOrigin('https://setting.example.com/path', 'https://env.example.com')).toBe(
      'https://env.example.com'
    )
    expect(resolvePublicOrigin('', '')).toBeNull()
    expect(resolvePublicOrigin('', 'not a url')).toBeNull()
  })
})

describe('instance name', () => {
  test('defaults to LazyBackup and rejects control characters / long values', () => {
    expect(resolveInstanceName('')).toBe(DEFAULT_INSTANCE_NAME)
    expect(resolveInstanceName('  Home  ')).toBe('Home')
    expect(validateInstanceName('Home')).toBeNull()
    expect(validateInstanceName('bad\nname')).toContain('instanceName')
    expect(validateInstanceName('x'.repeat(81))).toContain('instanceName')
    expect(parseBooleanSetting('true', false)).toBe(true)
    expect(parseBooleanSetting('false', true)).toBe(false)
    expect(parseBooleanSetting(undefined, false)).toBe(false)
  })
})

describe('payload fields and tags', () => {
  test('new tags are available and always present in delivered payloads', () => {
    for (const tag of ['serverName', 'source', 'destination', 'url', 'instanceName']) {
      expect(WEBHOOK_TAG_KEYS).toContain(tag)
      expect(SUCCESS_PING_TAG_KEYS).toContain(tag)
    }
    const payload = withPayloadDefaults(
      buildBackupFailedPayload({
        historyId: 'h1',
        errorMessage: 'boom',
        serverName: 'box',
        source: 'box: /srv/app',
        destination: 'This host: /backups/app',
        url: 'https://lb.example.com/history/h1',
        instanceName: 'Home',
      })
    )
    const tags = payloadToTags(payload)
    expect(tags).toMatchObject({
      serverName: 'box',
      source: 'box: /srv/app',
      destination: 'This host: /backups/app',
      url: 'https://lb.example.com/history/h1',
      instanceName: 'Home',
    })
    const minimal = withPayloadDefaults(
      buildBackupFailedPayload({ historyId: 'h2', errorMessage: 'x' })
    )
    expect(minimal).toMatchObject({
      serverName: null,
      source: '',
      destination: '',
      url: '',
      instanceName: '',
    })
  })

  test('presets print the server and link', () => {
    for (const preset of [...WEBHOOK_PRESETS, ...SUCCESS_PING_PRESETS]) {
      if (preset.id === 'default') continue
      const text = `${preset.url}\n${preset.headers}\n${preset.body}`
      expect(text).toContain('{{serverName}}')
      expect(text).toContain('{{url}}')
    }
  })

  test('buildNotificationUrl links runs, backups and uses no link without public URL', () => {
    expect(
      buildNotificationUrl('https://lb.example.com', {
        event: 'backup.failed',
        historyId: 'h1',
        configId: 'c1',
      })
    ).toBe('https://lb.example.com/history/h1')
    expect(
      buildNotificationUrl('https://lb.example.com', {
        event: 'backup.overdue',
        historyId: '',
        configId: 'c1',
      })
    ).toBe('https://lb.example.com/backups/c1')
    expect(
      buildNotificationUrl('https://lb.example.com', {
        event: 'backup.verify_failed',
        historyId: 'v1',
        configId: 'c1',
      })
    ).toBe('https://lb.example.com/backups/c1')
    expect(
      buildNotificationUrl(null, {
        event: 'backup.failed',
        historyId: 'h1',
        configId: 'c1',
      })
    ).toBe('')
  })
})
