import { describe, expect, test } from 'bun:test';
import {
  destinationCompareKey,
  destinationEndpointKey,
  destinationRelativePath,
  destinationsAreSame,
  destinationsNest,
  findExactConflictInList,
  findNestedOverlapsInList,
  getSuggestStorageRoot,
  isLocalPathInsideStorageRoots,
  slugifyName,
  suggestDestinationPath,
} from './destination';

describe('slugifyName', () => {
  test('lowercases and replaces non-alnum', () => {
    expect(slugifyName('My Site!')).toBe('my-site');
  });

  test('collapses dashes and trims edges', () => {
    expect(slugifyName('  --Foo__Bar--  ')).toBe('foo-bar');
  });

  test('falls back when empty', () => {
    expect(slugifyName('@@@')).toBe('backup');
    expect(slugifyName('')).toBe('backup');
  });
});

describe('getSuggestStorageRoot', () => {
  test('maps relative default to /backups', () => {
    expect(getSuggestStorageRoot('./backups')).toBe('/backups');
    expect(getSuggestStorageRoot('backups')).toBe('/backups');
    expect(getSuggestStorageRoot(undefined)).toBe('/backups');
  });

  test('keeps absolute roots', () => {
    expect(getSuggestStorageRoot('/data/backups/')).toBe('/data/backups');
  });
});

describe('suggestDestinationPath', () => {
  test('builds storage/server/backup path', () => {
    expect(
      suggestDestinationPath({
        serverName: 'Prod VPS',
        backupName: 'WordPress',
        storageRoot: '/backups',
      })
    ).toBe('/backups/prod-vps/wordpress');
  });
});

describe('isLocalPathInsideStorageRoots', () => {
  test('accepts paths inside any allowed root', () => {
    expect(isLocalPathInsideStorageRoots('/backups/app', ['/backups'])).toBe(true);
    expect(isLocalPathInsideStorageRoots('/app/backups/app', ['/backups', '/app/backups'])).toBe(
      true
    );
    expect(isLocalPathInsideStorageRoots('/backups', ['/backups/'])).toBe(true);
  });

  test('rejects paths outside the roots', () => {
    expect(isLocalPathInsideStorageRoots('/var/www', ['/backups'])).toBe(false);
    expect(isLocalPathInsideStorageRoots('/backups-other/app', ['/backups'])).toBe(false);
  });

  test('treats relative and home paths as unknown', () => {
    expect(isLocalPathInsideStorageRoots('backups/app', ['/data/backups'])).toBe(true);
    expect(isLocalPathInsideStorageRoots('~/backups/app', ['/data/backups'])).toBe(true);
    expect(isLocalPathInsideStorageRoots('', ['/backups'])).toBe(true);
  });
});

describe('destination comparison', () => {
  test('ignores trailing slashes', () => {
    expect(destinationsAreSame('/backups/foo', '/backups/foo/')).toBe(true);
    expect(destinationCompareKey('/backups/foo/')).toBe('/backups/foo');
  });

  test('detects nested paths', () => {
    expect(destinationsNest('/backups/a', '/backups/a/b')).toBe(true);
    expect(destinationsNest('/backups/a/b', '/backups/a')).toBe(true);
    expect(destinationsNest('/backups/a', '/backups/a')).toBe(false);
    expect(destinationsNest('/backups/a', '/backups/ab')).toBe(false);
  });
});

describe('findExactConflictInList', () => {
  const configs = [
    { id: '1', name: 'Alpha', destinationPath: '/backups/alpha' },
    { id: '2', name: 'Beta', destinationPath: '/backups/beta/' },
  ];

  test('finds exact conflict', () => {
    expect(findExactConflictInList(configs, '/backups/beta')).toEqual({
      id: '2',
      name: 'Beta',
    });
  });

  test('excludes self', () => {
    expect(findExactConflictInList(configs, '/backups/beta', '2')).toBeNull();
  });

  test('returns null when free', () => {
    expect(findExactConflictInList(configs, '/backups/gamma')).toBeNull();
  });
});

describe('dot-segment destination equivalence', () => {
  test('local destinations collapse . / .. / duplicate slashes', () => {
    const configs = [
      { id: '1', name: 'Alpha', destinationPath: '/backups/x' },
    ];
    for (const candidate of [
      '/backups/x',
      '/backups/x/',
      '/backups/x/.',
      '/backups/./x',
      '/backups/a/../x',
      '//backups//x//',
    ]) {
      expect(findExactConflictInList(configs, candidate)).toEqual({
        id: '1',
        name: 'Alpha',
      });
    }
    expect(destinationCompareKey('/a/../x')).toBe('/x');
    expect(destinationCompareKey('/x/.')).toBe('/x');
    expect(destinationCompareKey('//x//')).toBe('/x');
  });

  test('remote server destinations collapse dot segments too', () => {
    const configs = [
      {
        id: '1',
        name: 'Remote',
        destinationPath: '/srv/backups/app',
        destinationKind: 'server' as const,
        destinationServerId: 'srv-1',
      },
    ];
    for (const candidate of [
      '/srv/backups/app',
      '/srv/backups/app/',
      '/srv/backups/./app',
      '/srv/backups/x/../app',
      '//srv//backups//app',
    ]) {
      expect(
        findExactConflictInList(configs, candidate, undefined, {
          destinationKind: 'server',
          destinationServerId: 'srv-1',
        })
      ).toEqual({ id: '1', name: 'Remote' });
    }
    expect(
      findExactConflictInList(configs, '/srv/backups/app', undefined, {
        destinationKind: 'server',
        destinationServerId: 'srv-2',
      })
    ).toBeNull();
  });

  test('S3 prefixes ignore leading/trailing slashes and collapse dot segments', () => {
    const configs = [
      {
        id: '1',
        name: 'S3',
        destinationPath: 'backups/app',
        destinationKind: 's3' as const,
        destinationS3ProfileId: 'p1',
      },
    ];
    for (const candidate of [
      'backups/app',
      '/backups/app/',
      '//backups//app//',
      'backups/./app',
      'backups/other/../app',
    ]) {
      expect(
        findExactConflictInList(configs, candidate, undefined, {
          destinationKind: 's3',
          destinationS3ProfileId: 'p1',
        })
      ).toEqual({ id: '1', name: 'S3' });
    }
  });

  test('peer prefixes collapse dot segments and slash spellings', () => {
    const configs = [
      {
        id: '1',
        name: 'Peer',
        destinationPath: 'docs/site',
        destinationKind: 'peer' as const,
        destinationPeerId: 'peer-1',
      },
    ];
    for (const candidate of [
      'docs/site',
      '/docs/site/',
      'docs/./site',
      'docs/other/../site',
      '//docs//site//',
    ]) {
      expect(
        findExactConflictInList(configs, candidate, undefined, {
          destinationKind: 'peer',
          destinationPeerId: 'peer-1',
        })
      ).toEqual({ id: '1', name: 'Peer' });
    }
  });
});

describe('findNestedOverlapsInList', () => {
  const configs = [
    { id: '1', name: 'Parent', destinationPath: '/backups/site' },
    { id: '2', name: 'Other', destinationPath: '/backups/other' },
  ];

  test('finds nested overlaps', () => {
    expect(findNestedOverlapsInList(configs, '/backups/site/uploads')).toEqual([
      { id: '1', name: 'Parent' },
    ]);
  });

  test('excludes self and ignores exact matches', () => {
    expect(findNestedOverlapsInList(configs, '/backups/site', '1')).toEqual([]);
  });
});

describe('remote destination conflicts', () => {
  const configs = [
    {
      id: '1',
      name: 'Local',
      destinationPath: '/backups/shared',
      destinationKind: 'local' as const,
      destinationServerId: null,
    },
    {
      id: '2',
      name: 'Remote A',
      destinationPath: '/backups/shared',
      destinationKind: 'server' as const,
      destinationServerId: 'srv-a',
    },
    {
      id: '3',
      name: 'Remote B',
      destinationPath: '/data/out',
      destinationKind: 'server' as const,
      destinationServerId: 'srv-b',
    },
  ];

  test('same path on local vs remote does not conflict', () => {
    expect(
      findExactConflictInList(configs, '/backups/shared', undefined, {
        destinationKind: 'server',
        destinationServerId: 'srv-new',
      })
    ).toBeNull();
  });

  test('same path on same remote server conflicts', () => {
    expect(
      findExactConflictInList(configs, '/backups/shared/', undefined, {
        destinationKind: 'server',
        destinationServerId: 'srv-a',
      })
    ).toEqual({ id: '2', name: 'Remote A' });
  });

  test('same path on different remote servers does not conflict', () => {
    expect(
      findExactConflictInList(configs, '/data/out', undefined, {
        destinationKind: 'server',
        destinationServerId: 'srv-a',
      })
    ).toBeNull();
  });
});

describe('S3 destination keys and conflicts', () => {
  test('destinationEndpointKey for s3', () => {
    expect(
      destinationEndpointKey({
        destinationKind: 's3',
        destinationS3ProfileId: 'p1',
        destinationPath: '/backups/app/',
      })
    ).toBe('s3:p1:backups/app');
  });

  test('same prefix on same profile conflicts', () => {
    const configs = [
      {
        id: '1',
        name: 'S3 A',
        destinationPath: 'backups/app',
        destinationKind: 's3' as const,
        destinationS3ProfileId: 'p1',
      },
    ];
    expect(
      findExactConflictInList(configs, 'backups/app/', undefined, {
        destinationKind: 's3',
        destinationS3ProfileId: 'p1',
      })
    ).toEqual({ id: '1', name: 'S3 A' });
  });

  test('same prefix on different profiles does not conflict', () => {
    const configs = [
      {
        id: '1',
        name: 'S3 A',
        destinationPath: 'backups/app',
        destinationKind: 's3' as const,
        destinationS3ProfileId: 'p1',
      },
    ];
    expect(
      findExactConflictInList(configs, 'backups/app', undefined, {
        destinationKind: 's3',
        destinationS3ProfileId: 'p2',
      })
    ).toBeNull();
  });
});


describe('physical destination identity', () => {
  test('S3 endpoint normalization ignores host case, trailing slash and default port', () => {
    const base = destinationEndpointKey({
      destinationKind: 's3',
      destinationS3ProfileId: 'p1',
      destinationS3Profile: { endpoint: 'https://MinIO.Example/backup/', bucket: 'bucket' },
      destinationPath: 'shared/',
    });
    const equivalent = destinationEndpointKey({
      destinationKind: 's3',
      destinationS3ProfileId: 'p2',
      destinationS3Profile: { endpoint: 'https://minio.example:443/backup', bucket: 'bucket' },
      destinationPath: '/shared',
    });
    expect(base).toBe(equivalent);
    const httpA = destinationEndpointKey({
      destinationKind: 's3',
      destinationS3ProfileId: 'p1',
      destinationS3Profile: { endpoint: 'http://Host:80', bucket: 'bucket' },
      destinationPath: 'shared',
    });
    const httpB = destinationEndpointKey({
      destinationKind: 's3',
      destinationS3ProfileId: 'p2',
      destinationS3Profile: { endpoint: 'HTTP://host', bucket: 'bucket' },
      destinationPath: 'shared',
    });
    expect(httpA).toBe(httpB);
  });

  test('two S3 profiles pointing at the same endpoint+bucket conflict even with different ids', () => {
    const configs = [
      {
        id: '1',
        name: 'S3 A',
        destinationPath: 'shared',
        destinationKind: 's3' as const,
        destinationS3ProfileId: 'p1',
        destinationS3Profile: { endpoint: 'http://minio.lan:9000/', bucket: 'bucket' },
      },
    ];
    expect(
      findExactConflictInList(configs, 'shared/', undefined, {
        destinationKind: 's3',
        destinationS3ProfileId: 'p2',
        destinationS3Profile: { endpoint: 'http://minio.lan:9000', bucket: 'bucket' },
      })
    ).toEqual({ id: '1', name: 'S3 A' });
    expect(
      findExactConflictInList(configs, 'shared', undefined, {
        destinationKind: 's3',
        destinationS3ProfileId: 'p2',
        destinationS3Profile: { endpoint: 'http://minio.lan:9000', bucket: 'other' },
      })
    ).toBeNull();
    expect(
      findExactConflictInList(configs, 'shared', undefined, {
        destinationKind: 's3',
        destinationS3ProfileId: 'p2',
        destinationS3Profile: { endpoint: 'https://minio.lan:9000', bucket: 'bucket' },
      })
    ).toBeNull();
  });

  test('server identity uses host+port, and username only for relative or ~ paths', () => {
    const configs = [
      {
        id: '1',
        name: 'Remote',
        destinationPath: '/srv/backups',
        destinationKind: 'server' as const,
        destinationServerId: 'srv-a',
        destinationServer: { host: 'Host.LAN', port: 2222, username: 'alice' },
      },
    ];
    expect(
      findExactConflictInList(configs, '/srv/backups', undefined, {
        destinationKind: 'server',
        destinationServerId: 'srv-b',
        destinationServer: { host: 'host.lan', port: 2222, username: 'bob' },
      })
    ).toEqual({ id: '1', name: 'Remote' });
    expect(
      findExactConflictInList(configs, '/srv/backups', undefined, {
        destinationKind: 'server',
        destinationServerId: 'srv-b',
        destinationServer: { host: 'host.lan', port: 2200, username: 'bob' },
      })
    ).toBeNull();

    const relative = [
      {
        id: '2',
        name: 'Relative',
        destinationPath: '~/backups',
        destinationKind: 'server' as const,
        destinationServerId: 'srv-a',
        destinationServer: { host: 'host.lan', port: 22, username: 'alice' },
      },
    ];
    expect(
      findExactConflictInList(relative, '~/backups', undefined, {
        destinationKind: 'server',
        destinationServerId: 'srv-b',
        destinationServer: { host: 'host.lan', port: 22, username: 'bob' },
      })
    ).toBeNull();
    expect(
      findExactConflictInList(relative, '~/backups', undefined, {
        destinationKind: 'server',
        destinationServerId: 'srv-b',
        destinationServer: { host: 'HOST.LAN', port: 22, username: 'alice' },
      })
    ).toEqual({ id: '2', name: 'Relative' });
  });

  test('nesting works across equivalent endpoints and ignores other buckets', () => {
    const parent = {
      destinationKind: 's3' as const,
      destinationS3ProfileId: 'p1',
      destinationS3Profile: { endpoint: 'http://minio.lan:9000/', bucket: 'bucket' },
      destinationPath: 'backups',
    };
    expect(
      destinationRelativePath(parent, {
        destinationKind: 's3',
        destinationS3ProfileId: 'p2',
        destinationS3Profile: { endpoint: 'http://minio.lan:9000', bucket: 'bucket' },
        destinationPath: 'backups/db',
      })
    ).toBe('db');
    expect(
      destinationRelativePath(parent, {
        destinationKind: 's3',
        destinationS3ProfileId: 'p2',
        destinationS3Profile: { endpoint: 'http://minio.lan:9000', bucket: 'other' },
        destinationPath: 'backups/db',
      })
    ).toBeNull();
  });
});
