import { describe, expect, test } from 'bun:test'
// Bypass process-wide module mocks (middleware.test mocks @/lib/auth).
const {
  LOCAL_SOURCE_REMOTE_EXEC_DENIED,
  READ_ONLY_DOWNLOAD_DENIED,
  REMOTE_EXEC_DENIED,
  RESTORE_RETARGET_DENIED,
  RemoteExecPermissionError,
  assertCanBackUpLocalSource,
  assertCanRetargetLifecycleCommands,
  assertCanRetargetPreBackupCommands,
  assertCanRetargetRestore,
  assertCanSetLifecycleCommands,
  assertCanSetPreBackupCommands,
  authAllowsAuthorizeKeys,
  authAllowsRemoteExec,
  authAllowsWrite,
  authHasPermission,
  isReadOnlyApiException,
  lifecycleCommandChangeRequiresRemoteExec,
  lifecycleRetargetRequiresRemoteExec,
  normalizeApiTokenPermissionsInput,
  parseApiTokenPermissions,
  preBackupChangeRequiresRemoteExec,
  serializeApiTokenPermissions,
} = await import(`./permissions.ts?real=${Date.now()}`)
type ApiTokenPermission = import('./permissions').ApiTokenPermission

describe('parseApiTokenPermissions', () => {
  test('parses valid JSON array', () => {
    expect(parseApiTokenPermissions('["remote_exec"]')).toEqual(['remote_exec'])
    expect(parseApiTokenPermissions('["read_only"]')).toEqual(['read_only'])
  })

  test('ignores unknown and duplicates', () => {
    expect(parseApiTokenPermissions('["remote_exec","nope","remote_exec"]')).toEqual([
      'remote_exec',
    ])
  })

  test('empty / invalid → []', () => {
    expect(parseApiTokenPermissions(null)).toEqual([])
    expect(parseApiTokenPermissions('')).toEqual([])
    expect(parseApiTokenPermissions('{')).toEqual([])
    expect(parseApiTokenPermissions('"remote_exec"')).toEqual([])
  })
})

describe('serialize / normalize', () => {
  test('serialize round-trips', () => {
    expect(serializeApiTokenPermissions(['remote_exec'])).toBe('["remote_exec"]')
    expect(serializeApiTokenPermissions([])).toBe('[]')
  })

  test('normalize rejects unknown', () => {
    expect(() => normalizeApiTokenPermissionsInput(['remote_exec', 'admin'])).toThrow(
      /Unknown permission/
    )
    expect(normalizeApiTokenPermissionsInput(['remote_exec'])).toEqual(['remote_exec'])
    expect(normalizeApiTokenPermissionsInput(['read_only'])).toEqual(['read_only'])
    expect(normalizeApiTokenPermissionsInput([])).toEqual([])
  })

  test('normalize rejects read_only combined with remote_exec', () => {
    expect(() =>
      normalizeApiTokenPermissionsInput(['read_only', 'remote_exec'])
    ).toThrow(/cannot be combined/)
  })
})

describe('authHasPermission / remote_exec', () => {
  test('session and unlocked always allow', () => {
    expect(
      authAllowsRemoteExec({ authorized: true, via: 'session' })
    ).toBe(true)
    expect(
      authAllowsRemoteExec({ authorized: true, via: 'unlocked' })
    ).toBe(true)
  })

  test('bearer requires permission', () => {
    expect(
      authAllowsRemoteExec({
        authorized: true,
        via: 'bearer',
        apiToken: { permissions: [] },
      })
    ).toBe(false)
    expect(
      authHasPermission(
        {
          authorized: true,
          via: 'bearer',
          apiToken: { permissions: ['remote_exec'] },
        },
        'remote_exec'
      )
    ).toBe(true)
  })

  test('unauthorized never allows', () => {
    expect(authAllowsRemoteExec({ authorized: false, via: 'none' })).toBe(false)
  })
})

describe('authAllowsAuthorizeKeys', () => {
  const bearer = (permissions: ApiTokenPermission[]) =>
    ({ authorized: true, via: 'bearer', apiToken: { permissions } }) as const

  test('session/unlocked allow; plain and read_only bearers do not', () => {
    expect(authAllowsAuthorizeKeys({ authorized: true, via: 'session' })).toBe(true)
    expect(authAllowsAuthorizeKeys({ authorized: true, via: 'unlocked' })).toBe(true)
    expect(authAllowsAuthorizeKeys(bearer([]))).toBe(false)
    expect(authAllowsAuthorizeKeys(bearer(['read_only']))).toBe(false)
    expect(authAllowsAuthorizeKeys({ authorized: false, via: 'none' })).toBe(false)
  })

  test('authorize_keys (also with read_only) or remote_exec allow', () => {
    expect(authAllowsAuthorizeKeys(bearer(['authorize_keys']))).toBe(true)
    expect(authAllowsAuthorizeKeys(bearer(['read_only', 'authorize_keys']))).toBe(true)
    expect(authAllowsAuthorizeKeys(bearer(['remote_exec']))).toBe(true)
  })

  test('authorize_keys does not grant remote_exec', () => {
    expect(authAllowsRemoteExec(bearer(['authorize_keys']))).toBe(false)
  })

  test('normalize accepts read_only + authorize_keys', () => {
    expect(normalizeApiTokenPermissionsInput(['read_only', 'authorize_keys'])).toEqual([
      'read_only',
      'authorize_keys',
    ])
  })
})

describe('preBackupChangeRequiresRemoteExec', () => {
  test('empty / clear does not require', () => {
    expect(preBackupChangeRequiresRemoteExec('', 'echo hi')).toBe(false)
    expect(preBackupChangeRequiresRemoteExec(undefined, null)).toBe(false)
  })

  test('unchanged does not require', () => {
    expect(preBackupChangeRequiresRemoteExec('echo hi', 'echo hi')).toBe(false)
    expect(preBackupChangeRequiresRemoteExec('  echo hi\n', 'echo hi')).toBe(false)
  })

  test('set or change requires', () => {
    expect(preBackupChangeRequiresRemoteExec('echo hi', null)).toBe(true)
    expect(preBackupChangeRequiresRemoteExec('echo bye', 'echo hi')).toBe(true)
  })
})

describe('assertCanSetPreBackupCommands', () => {
  test('throws RemoteExecPermissionError for bearer without permission', () => {
    expect(() =>
      assertCanSetPreBackupCommands(
        { authorized: true, via: 'bearer', apiToken: { permissions: [] } },
        'rm -rf /'
      )
    ).toThrow(RemoteExecPermissionError)
    try {
      assertCanSetPreBackupCommands(
        { authorized: true, via: 'bearer', apiToken: { permissions: [] } },
        'rm -rf /'
      )
    } catch (error) {
      expect(error).toBeInstanceOf(RemoteExecPermissionError)
      expect((error as Error).message).toBe(REMOTE_EXEC_DENIED)
    }
  })

  test('allows when remote_exec present', () => {
    expect(() =>
      assertCanSetPreBackupCommands(
        {
          authorized: true,
          via: 'bearer',
          apiToken: { permissions: ['remote_exec'] },
        },
        'echo ok'
      )
    ).not.toThrow()
  })
})

describe('assertCanRetargetPreBackupCommands', () => {
  const noExec = {
    authorized: true,
    via: 'bearer' as const,
    apiToken: { permissions: [] },
  }

  test('blocks retargeting stored commands to another source host', () => {
    expect(() =>
      assertCanRetargetPreBackupCommands(noExec, undefined, 'systemctl stop app', true)
    ).toThrow(RemoteExecPermissionError)
    expect(() =>
      assertCanRetargetPreBackupCommands(noExec, 'systemctl stop app', 'systemctl stop app', true)
    ).toThrow(RemoteExecPermissionError)
  })

  test('does not block unchanged endpoints or cleared commands', () => {
    expect(() =>
      assertCanRetargetPreBackupCommands(noExec, undefined, 'systemctl stop app', false)
    ).not.toThrow()
    expect(() =>
      assertCanRetargetPreBackupCommands(noExec, '', 'systemctl stop app', true)
    ).not.toThrow()
  })

  test('allows sessions and remote_exec tokens', () => {
    expect(() =>
      assertCanRetargetPreBackupCommands(
        { authorized: true, via: 'session' },
        undefined,
        'systemctl stop app',
        true
      )
    ).not.toThrow()
    expect(() =>
      assertCanRetargetPreBackupCommands(
        { authorized: true, via: 'bearer', apiToken: { permissions: ['remote_exec'] } },
        undefined,
        'systemctl stop app',
        true
      )
    ).not.toThrow()
  })
})

describe('assertCanSetLifecycleCommands', () => {
  const noExec = {
    authorized: true,
    via: 'bearer' as const,
    apiToken: { permissions: [] },
  }
  const exec = {
    authorized: true,
    via: 'bearer' as const,
    apiToken: { permissions: ['remote_exec'] },
  }

  test('blocks post-backup and on-failure commands for a plain bearer', () => {
    expect(() =>
      assertCanSetLifecycleCommands(noExec, { postBackupCommands: 'docker restart app' })
    ).toThrow(RemoteExecPermissionError)
    expect(() =>
      assertCanSetLifecycleCommands(noExec, { onFailureCommands: 'notify.sh' })
    ).toThrow(RemoteExecPermissionError)
  })

  test('blocks only the field that changed', () => {
    expect(() =>
      assertCanSetLifecycleCommands(
        noExec,
        { preBackupCommands: 'echo same', postBackupCommands: 'echo new' },
        { preBackupCommands: 'echo same', postBackupCommands: null }
      )
    ).toThrow(RemoteExecPermissionError)
    expect(() =>
      assertCanSetLifecycleCommands(
        noExec,
        { preBackupCommands: 'echo same', postBackupCommands: '' },
        { preBackupCommands: 'echo same', postBackupCommands: 'echo old' }
      )
    ).not.toThrow()
  })

  test('allows unchanged, cleared, omitted and remote_exec edits', () => {
    expect(() =>
      assertCanSetLifecycleCommands(
        noExec,
        { onFailureCommands: 'notify.sh' },
        { onFailureCommands: 'notify.sh' }
      )
    ).not.toThrow()
    expect(() =>
      assertCanSetLifecycleCommands(noExec, { postBackupCommands: null })
    ).not.toThrow()
    expect(() => assertCanSetLifecycleCommands(noExec, {})).not.toThrow()
    expect(() =>
      assertCanSetLifecycleCommands(exec, { postBackupCommands: 'echo hi' })
    ).not.toThrow()
  })

  test('lifecycleCommandChangeRequiresRemoteExec matches the pre-backup rule', () => {
    expect(lifecycleCommandChangeRequiresRemoteExec('echo hi', null)).toBe(true)
    expect(lifecycleCommandChangeRequiresRemoteExec('  echo hi\n', 'echo hi')).toBe(false)
    expect(lifecycleCommandChangeRequiresRemoteExec('', 'echo hi')).toBe(false)
    expect(lifecycleCommandChangeRequiresRemoteExec(undefined, null)).toBe(false)
  })
})

describe('assertCanRetargetLifecycleCommands', () => {
  const noExec = {
    authorized: true,
    via: 'bearer' as const,
    apiToken: { permissions: [] },
  }

  test('blocks moving any stored hook to another source host', () => {
    expect(() =>
      assertCanRetargetLifecycleCommands(
        noExec,
        {},
        { onFailureCommands: 'notify.sh' },
        true
      )
    ).toThrow(RemoteExecPermissionError)
    expect(() =>
      assertCanRetargetLifecycleCommands(
        noExec,
        { postBackupCommands: 'docker restart app' },
        { postBackupCommands: null },
        true
      )
    ).toThrow(RemoteExecPermissionError)
  })

  test('does not block unchanged endpoints or cleared commands', () => {
    expect(() =>
      assertCanRetargetLifecycleCommands(
        noExec,
        {},
        { postBackupCommands: 'docker restart app' },
        false
      )
    ).not.toThrow()
    expect(() =>
      assertCanRetargetLifecycleCommands(
        noExec,
        { onFailureCommands: '' },
        { onFailureCommands: 'notify.sh' },
        true
      )
    ).not.toThrow()
  })

  test('lifecycleRetargetRequiresRemoteExec ignores blank command text', () => {
    expect(
      lifecycleRetargetRequiresRemoteExec({
        incoming: { postBackupCommands: '  ' },
        existing: { preBackupCommands: null },
        sourceEndpointChanged: true,
      })
    ).toBe(false)
    expect(
      lifecycleRetargetRequiresRemoteExec({
        incoming: {},
        existing: { onFailureCommands: 'notify.sh' },
        sourceEndpointChanged: true,
      })
    ).toBe(true)
  })
})

describe('assertCanBackUpLocalSource', () => {
  const noExec = {
    authorized: true,
    via: 'bearer' as const,
    apiToken: { permissions: [] },
  }
  const exec = {
    authorized: true,
    via: 'bearer' as const,
    apiToken: { permissions: ['remote_exec'] },
  }

  test('does nothing for paths inside storage or non-local sources', () => {
    expect(() => assertCanBackUpLocalSource(noExec, false)).not.toThrow()
  })

  test('blocks a plain bearer for an outside path', () => {
    expect(() => assertCanBackUpLocalSource(noExec, true)).toThrow(
      RemoteExecPermissionError
    )
    try {
      assertCanBackUpLocalSource(noExec, true)
    } catch (error) {
      expect((error as Error).message).toBe(LOCAL_SOURCE_REMOTE_EXEC_DENIED)
    }
  })

  test('allows sessions, unlocked and remote_exec tokens', () => {
    expect(() =>
      assertCanBackUpLocalSource({ authorized: true, via: 'session' }, true)
    ).not.toThrow()
    expect(() =>
      assertCanBackUpLocalSource({ authorized: true, via: 'unlocked' }, true)
    ).not.toThrow()
    expect(() => assertCanBackUpLocalSource(exec, true)).not.toThrow()
  })

  test('read_only is still blocked (it has no remote_exec)', () => {
    expect(() =>
      assertCanBackUpLocalSource(
        { authorized: true, via: 'bearer', apiToken: { permissions: ['read_only'] } },
        true
      )
    ).toThrow(RemoteExecPermissionError)
  })
})

describe('assertCanRetargetRestore', () => {
  const noExec = {
    authorized: true,
    via: 'bearer' as const,
    apiToken: { permissions: [] },
  }
  const exec = {
    authorized: true,
    via: 'bearer' as const,
    apiToken: { permissions: ['remote_exec'] },
  }

  test('in-place restores do not need remote_exec', () => {
    expect(() => assertCanRetargetRestore(noExec, false)).not.toThrow()
  })

  test('retargets are blocked with a clear message', () => {
    expect(() => assertCanRetargetRestore(noExec, true)).toThrow(
      RemoteExecPermissionError
    )
    try {
      assertCanRetargetRestore(noExec, true)
    } catch (error) {
      expect((error as Error).message).toBe(RESTORE_RETARGET_DENIED)
    }
  })

  test('sessions, unlocked and remote_exec tokens may retarget', () => {
    expect(() =>
      assertCanRetargetRestore({ authorized: true, via: 'session' }, true)
    ).not.toThrow()
    expect(() =>
      assertCanRetargetRestore({ authorized: true, via: 'unlocked' }, true)
    ).not.toThrow()
    expect(() => assertCanRetargetRestore(exec, true)).not.toThrow()
  })
})

describe('read_only download message', () => {
  test('names the permission and the alternative', () => {
    expect(READ_ONLY_DOWNLOAD_DENIED).toMatch(/read_only/)
    expect(READ_ONLY_DOWNLOAD_DENIED).toMatch(/browser session/)
  })
})

describe('authAllowsWrite', () => {
  test('session and unlocked always write', () => {
    expect(authAllowsWrite({ authorized: true, via: 'session' })).toBe(true)
    expect(authAllowsWrite({ authorized: true, via: 'unlocked' })).toBe(true)
  })

  test('unauthorized never writes', () => {
    expect(authAllowsWrite({ authorized: false, via: 'none' })).toBe(false)
    expect(authAllowsWrite({ authorized: false, via: 'bearer' })).toBe(false)
  })

  test('bearer without read_only still writes (existing tokens)', () => {
    expect(
      authAllowsWrite({
        authorized: true,
        via: 'bearer',
        apiToken: { permissions: [] },
      })
    ).toBe(true)
    expect(
      authAllowsWrite({
        authorized: true,
        via: 'bearer',
        apiToken: { permissions: ['remote_exec'] },
      })
    ).toBe(true)
  })

  test('bearer with read_only cannot write', () => {
    expect(
      authAllowsWrite({
        authorized: true,
        via: 'bearer',
        apiToken: { permissions: ['read_only'] },
      })
    ).toBe(false)
  })

  test('session with hypothetical read_only still writes', () => {
    expect(
      authAllowsWrite({
        authorized: true,
        via: 'session',
        apiToken: { permissions: ['read_only'] },
      })
    ).toBe(true)
  })
})

describe('isReadOnlyApiException', () => {
  test('lets authorize-key through (the route checks authorize_keys)', () => {
    expect(isReadOnlyApiException('POST', '/api/servers/abc/authorize-key')).toBe(true)
    expect(isReadOnlyApiException('DELETE', '/api/servers/abc/authorize-key')).toBe(true)
    expect(isReadOnlyApiException('PUT', '/api/servers/abc/authorize-key')).toBe(false)
    expect(isReadOnlyApiException('DELETE', '/api/servers/abc')).toBe(false)
    expect(isReadOnlyApiException('POST', '/api/servers/abc/exec')).toBe(false)
  })

  test('allows GET and /mcp', () => {
    expect(isReadOnlyApiException('GET', '/api/status')).toBe(true)
    expect(isReadOnlyApiException('HEAD', '/api/backups')).toBe(true)
    expect(isReadOnlyApiException('POST', '/mcp')).toBe(true)
    expect(isReadOnlyApiException('DELETE', '/mcp')).toBe(true)
  })

  test('allows validate and tests of stored endpoints by id', () => {
    expect(isReadOnlyApiException('POST', '/api/backups/abc/validate')).toBe(true)
    expect(isReadOnlyApiException('POST', '/api/backups/abc/verify')).toBe(true)
    expect(isReadOnlyApiException('POST', '/api/servers/abc/test')).toBe(true)
    expect(isReadOnlyApiException('POST', '/api/s3-profiles/abc/test')).toBe(true)
  })

  test('blocks ad-hoc probes with caller-supplied targets (SSRF)', () => {
    expect(isReadOnlyApiException('POST', '/api/backups/database/test')).toBe(false)
    expect(isReadOnlyApiException('POST', '/api/backups/database/list')).toBe(false)
    expect(isReadOnlyApiException('POST', '/api/backups/bulk')).toBe(false)
    expect(isReadOnlyApiException('POST', '/api/servers/test')).toBe(false)
    expect(isReadOnlyApiException('POST', '/api/s3-profiles/test')).toBe(false)
    expect(isReadOnlyApiException('POST', '/api/git-repos/test')).toBe(false)
  })

  test('blocks mutating REST', () => {
    expect(isReadOnlyApiException('POST', '/api/backups')).toBe(false)
    expect(isReadOnlyApiException('POST', '/api/backups/abc/run')).toBe(false)
    expect(isReadOnlyApiException('DELETE', '/api/servers/abc')).toBe(false)
    expect(isReadOnlyApiException('PATCH', '/api/settings')).toBe(false)
  })
})
