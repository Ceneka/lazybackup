import { describe, expect, test } from 'bun:test';
import {
  assertAddressAllowed,
  assertS3EndpointAllowed,
  assertS3EndpointHostSync,
  classifyHostname,
  classifyIpAddress,
  parseS3EndpointUrl,
} from './endpoint';

describe('classifyIpAddress', () => {
  test('loopback and link-local / metadata', () => {
    expect(classifyIpAddress('127.0.0.1')).toBe('loopback');
    expect(classifyIpAddress('::1')).toBe('loopback');
    expect(classifyIpAddress('169.254.169.254')).toBe('metadata');
    expect(classifyIpAddress('100.100.100.200')).toBe('metadata');
    expect(classifyIpAddress('fd00:ec2::254')).toBe('metadata');
    expect(classifyIpAddress('::ffff:a9fe:a9fe')).toBe('metadata');
    expect(classifyIpAddress('169.254.1.1')).toBe('link-local');
    expect(classifyIpAddress('fe80::1')).toBe('link-local');
    expect(classifyIpAddress('febf::1')).toBe('link-local');
  });

  test('private ranges', () => {
    expect(classifyIpAddress('10.0.0.5')).toBe('private');
    expect(classifyIpAddress('192.168.1.10')).toBe('private');
    expect(classifyIpAddress('172.16.0.1')).toBe('private');
    expect(classifyIpAddress('100.64.1.1')).toBe('private');
  });

  test('IPv6 unspecified and multicast are never public', () => {
    // Connecting to :: reaches loopback on Linux, so it must not be public.
    expect(classifyIpAddress('::')).toBe('loopback');
    expect(classifyIpAddress('0:0:0:0:0:0:0:0')).toBe('loopback');
    expect(classifyIpAddress('ff02::1')).not.toBe('public');
  });

  test('public', () => {
    expect(classifyIpAddress('1.1.1.1')).toBe('public');
    expect(classifyIpAddress('8.8.8.8')).toBe('public');
  });
});

describe('classifyHostname', () => {
  test('localhost and metadata names', () => {
    expect(classifyHostname('localhost')).toBe('loopback');
    expect(classifyHostname('metadata.google.internal')).toBe('metadata');
  });
});

describe('assertS3EndpointHostSync', () => {
  test('blocks metadata IP', () => {
    expect(() => assertS3EndpointHostSync('http://169.254.169.254/latest/meta-data/')).toThrow(
      /metadata|link-local/i
    );
  });

  test('blocks loopback MinIO even with the profile checkbox', () => {
    expect(() => assertS3EndpointHostSync('http://127.0.0.1:9000')).toThrow(/private|loopback/i);
    expect(() => assertS3EndpointHostSync('http://[::1]:9000')).toThrow(/private|loopback/i);
    expect(() =>
      assertS3EndpointHostSync('http://127.0.0.1:9000', { allowPrivate: true })
    ).toThrow(/loopback/i);
    expect(() =>
      assertS3EndpointHostSync('http://[::1]:9000', { allowPrivate: true })
    ).toThrow(/loopback/i);
  });

  test('the profile checkbox allows private LAN addresses but not link-local', () => {
    expect(() =>
      assertS3EndpointHostSync('http://192.168.1.20:9000', { allowPrivate: true })
    ).not.toThrow();
    expect(() =>
      assertS3EndpointHostSync('http://10.1.2.3:9000', { allowPrivate: true })
    ).not.toThrow();
    expect(() =>
      assertS3EndpointHostSync('http://169.254.1.1:9000', { allowPrivate: true })
    ).toThrow(/link-local/i);
    expect(() =>
      assertS3EndpointHostSync('http://[fe80::1]:9000', { allowPrivate: true })
    ).toThrow(/link-local/i);
    expect(() =>
      assertS3EndpointHostSync('http://169.254.169.254/', { allowPrivate: true })
    ).toThrow(/metadata/i);
  });

  test('ALLOW_PRIVATE_S3_ENDPOINTS=true keeps its wider behaviour', () => {
    const previous = process.env.ALLOW_PRIVATE_S3_ENDPOINTS;
    process.env.ALLOW_PRIVATE_S3_ENDPOINTS = 'true';
    try {
      expect(() => assertS3EndpointHostSync('http://127.0.0.1:9000')).not.toThrow();
      expect(() => assertS3EndpointHostSync('http://[::1]:9000')).not.toThrow();
      expect(() => assertS3EndpointHostSync('http://169.254.1.1:9000')).not.toThrow();
      expect(() => assertS3EndpointHostSync('http://169.254.169.254/')).toThrow(/metadata/i);
    } finally {
      if (previous === undefined) delete process.env.ALLOW_PRIVATE_S3_ENDPOINTS;
      else process.env.ALLOW_PRIVATE_S3_ENDPOINTS = previous;
    }
  });

  test('blocks the IPv6 unspecified address (reaches loopback on Linux)', () => {
    expect(() => assertS3EndpointHostSync('http://[::]:9000')).toThrow(/private|loopback/i);
    expect(() => assertS3EndpointHostSync('http://[0:0:0:0:0:0:0:0]:9000')).toThrow(
      /private|loopback/i
    );
  });

  test('allows public HTTPS hostnames without resolving', () => {
    const url = parseS3EndpointUrl('https://s3.amazonaws.com');
    expect(url.hostname).toBe('s3.amazonaws.com');
    expect(() => assertS3EndpointHostSync('https://s3.amazonaws.com')).not.toThrow();
  });

  test('assertAddressAllowed respects env-equivalent policy', () => {
    expect(() => assertAddressAllowed('192.168.0.5')).toThrow(
      /This storage is on my local network/
    );
    expect(() => assertAddressAllowed('192.168.0.5', { allowPrivate: true })).not.toThrow();
    expect(() => assertAddressAllowed('169.254.1.1', { allowPrivate: true })).toThrow(
      /link-local/i
    );
    expect(() => assertAddressAllowed('169.254.169.254', { allowPrivate: true })).toThrow(
      /metadata/i
    );
    expect(() => assertAddressAllowed('127.0.0.1', { allowPrivate: true })).toThrow(
      /loopback/i
    );
  });
});

describe('assertS3EndpointAllowed', () => {
  test('returns the exact public answers to pin into the S3 transport', async () => {
    const addresses = await assertS3EndpointAllowed(
      'https://objects.example',
      {},
      (async () => [{ address: '203.0.114.10', family: 4 }]) as never
    );
    expect(addresses).toEqual(['203.0.114.10']);
  });

  test('rejects a hostname whose resolved answer changes to metadata', async () => {
    await expect(
      assertS3EndpointAllowed(
        'https://objects.example',
        {},
        (async () => [{ address: '169.254.169.254', family: 4 }]) as never
      )
    ).rejects.toThrow(/metadata|SSRF/i);
  });
});
