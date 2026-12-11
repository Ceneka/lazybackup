import { describe, expect, test } from 'bun:test';
import {
  knownHostsHostField,
  sshStrictHostKeyCliOptions,
  sshStrictHostKeyPinnedCliOptions,
} from './known-hosts';

describe('known hosts helpers', () => {
  test('formats non-22 ports with brackets', () => {
    expect(knownHostsHostField('example.com', 22)).toBe('example.com');
    expect(knownHostsHostField('example.com', 2222)).toBe('[example.com]:2222');
  });

  test('rejects an invalid host or port', () => {
    expect(() => knownHostsHostField('bad host', 22)).toThrow();
    expect(() => knownHostsHostField('example.com', 0)).toThrow();
  });

  test('TOFU options pin into the app known_hosts file', () => {
    const options = sshStrictHostKeyCliOptions('/tmp/lb-known-hosts');
    expect(options).toContain('BatchMode=yes');
    expect(options).toContain('StrictHostKeyChecking=accept-new');
    expect(options).toContain('UserKnownHostsFile=/tmp/lb-known-hosts');
    expect(options).toContain('GlobalKnownHostsFile=/dev/null');
  });

  test('pinned options only accept already-known host keys', () => {
    const options = sshStrictHostKeyPinnedCliOptions('/tmp/lb-known-hosts');
    expect(options).toContain('StrictHostKeyChecking=yes');
    expect(options).not.toContain('StrictHostKeyChecking=accept-new');
  });
});
