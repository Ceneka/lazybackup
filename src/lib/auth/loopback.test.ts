import { describe, expect, test } from 'bun:test'
import { isLoopbackHostname } from './loopback'

describe('isLoopbackHostname', () => {
  test('accepts loopback names and addresses', () => {
    for (const host of [
      'localhost',
      'LOCALHOST',
      'localhost.',
      'app.localhost',
      '127.0.0.1',
      '127.1.2.3',
      '[::1]',
      '::1',
      '::ffff:127.0.0.1',
    ]) {
      expect(isLoopbackHostname(host)).toBe(true)
    }
  })

  test('treats LAN names, public hosts and empty values as reachable from elsewhere', () => {
    for (const host of [
      '192.168.1.20',
      '10.0.0.5',
      'backup.example.com',
      'backup.lan',
      '0.0.0.0',
      '127.0.0.999',
      '::2',
      '',
    ]) {
      expect(isLoopbackHostname(host)).toBe(false)
    }
  })
})
