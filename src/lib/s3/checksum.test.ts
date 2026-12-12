import { describe, expect, test } from 'bun:test';
import { createHash } from 'crypto';
import { isChecksumUnsupportedError, sha256HexToBase64 } from './index';

describe('sha256HexToBase64', () => {
  test('converts the hex digest S3 expects', () => {
    const hex = createHash('sha256').update('hello').digest('hex');
    expect(sha256HexToBase64(hex)).toBe('LPJNul+wow4m6DsqxbninhsWHlwfp0JecwQzYpOLmCQ=');
  });

  test('accepts upper-case hex and rejects garbage', () => {
    const hex = createHash('sha256').update('hello').digest('hex').toUpperCase();
    expect(sha256HexToBase64(hex)).toBe('LPJNul+wow4m6DsqxbninhsWHlwfp0JecwQzYpOLmCQ=');
    expect(() => sha256HexToBase64('not-a-digest')).toThrow(/Invalid SHA-256/);
    expect(() => sha256HexToBase64('')).toThrow(/Invalid SHA-256/);
  });
});

function s3Error(
  name: string,
  message: string,
  httpStatusCode?: number
): Error & { $metadata?: { httpStatusCode: number } } {
  const error = new Error(message) as Error & {
    $metadata?: { httpStatusCode: number };
  };
  error.name = name;
  if (httpStatusCode) error.$metadata = { httpStatusCode };
  return error;
}

describe('isChecksumUnsupportedError', () => {
  test('retries when a provider rejects the checksum header', () => {
    expect(
      isChecksumUnsupportedError(
        s3Error('InvalidRequest', "Unsupported header 'x-amz-sdk-checksum-algorithm'", 400)
      )
    ).toBe(true);
    expect(
      isChecksumUnsupportedError(
        s3Error('NotImplemented', 'A header you provided implies functionality that is not implemented', 501)
      )
    ).toBe(true);
    expect(
      isChecksumUnsupportedError(
        s3Error('InvalidRequest', 'Checksum algorithm SHA256 is not supported by this endpoint', 400)
      )
    ).toBe(true);
  });

  test('does not retry when the digest does not match the body', () => {
    expect(
      isChecksumUnsupportedError(
        s3Error('XAmzContentSHA256Mismatch', 'The provided checksum did not match the content')
      )
    ).toBe(false);
    expect(
      isChecksumUnsupportedError(
        s3Error('BadDigest', 'The Content-MD5 you specified did not match what we received')
      )
    ).toBe(false);
    expect(
      isChecksumUnsupportedError(
        s3Error('ChecksumMismatchError', 'The object checksum does not match')
      )
    ).toBe(false);
  });

  test('ignores unrelated failures (network, permissions, missing multipart)', () => {
    const network = s3Error('ECONNREFUSED', 'connect ECONNREFUSED 10.0.0.1:9000');
    expect(isChecksumUnsupportedError(network)).toBe(false);
    expect(isChecksumUnsupportedError(s3Error('AccessDenied', 'Access Denied', 403))).toBe(false);
    expect(
      isChecksumUnsupportedError(
        s3Error('NotImplemented', 'Multipart upload is not implemented', 501)
      )
    ).toBe(false);
    expect(isChecksumUnsupportedError('not an error object')).toBe(false);
    expect(isChecksumUnsupportedError(null)).toBe(false);
  });
});
