import { z } from 'zod'
import type { ApiOperation } from '../types'
import { s3ProfileSchema } from '@/lib/s3/schema'
import { gitRepoSchema } from '@/lib/git/schema'
import {
  serverInputSchema,
} from '@/lib/ssh/key-validate'
import {
  sshKeyCreateSchema,
  sshKeyGenerateSchema,
  sshKeyUpdateSchema,
} from '@/lib/ssh/ssh-key-schemas'
import { serverExecSchema, authorizeKeySchema } from '@/lib/ssh/request-schemas'

// Docs-only: `PUT /api/servers/{id}` is a partial merge (omitted keys keep
// their stored value). `serverInputSchema` in lib/ssh/key-validate.ts is the
// shared create shape.
const serverUpdateDocsSchema = serverInputSchema.partial()

// Docs-only: `PUT /api/s3-profiles/{id}` is a partial merge. `s3ProfileUpdateSchema`
// in lib/s3/schema.ts is transformed and currently still lists required fields.
const s3ProfileUpdateDocsSchema = z.object({
  name: z.string().trim().min(1, 'Name is required').optional(),
  endpoint: z.string().trim().url('Endpoint must be a valid URL').optional(),
  region: z.string().trim().min(1).optional(),
  bucket: z.string().trim().min(1, 'Bucket is required').optional(),
  accessKeyId: z.string().trim().min(1, 'Access key is required').optional(),
  secretAccessKey: z.string().optional(),
  forcePathStyle: z.boolean().optional(),
  allowPrivateEndpoint: z.boolean().optional(),
})

// Docs-only: `PUT /api/git-repos/{id}` is a partial merge. `gitRepoSchema` in
// lib/git/schema.ts is transformed and currently still lists required fields.
const gitRepoUpdateDocsSchema = z.object({
  name: z.string().trim().min(1, 'Name is required').optional(),
  url: z.string().trim().min(1, 'Git URL is required').optional(),
  sshKeyId: z.string().trim().min(1).nullable().optional(),
})

// Docs-only: `POST /api/servers/test` reads the JSON body by hand and checks
// `host`, `username` and `authType`; the remaining connection fields are optional.
const serverProbeDocsSchema = z.object({
  name: z.string().optional(),
  host: z.string().min(1),
  port: z.number().int().min(1).max(65535).default(22),
  username: z.string().min(1),
  authType: z.enum(['password', 'key']),
  password: z.string().nullable().optional(),
  privateKey: z.string().nullable().optional(),
  sshKeyId: z.string().nullable().optional(),
  systemKeyPath: z.string().nullable().optional(),
})

const AD_HOC_PROBE_NONE = (route: string) =>
  `Ad-hoc probe with caller-supplied target/credentials; save the stored resource and test it by id instead (${route}).`
const SSH_KEY_MATERIAL_NONE =
  'Creating or editing an SSH key by pasting key material is browser-only; use generate_ssh_key for a new key.'
const AUTHORIZE_KEY_NONE =
  'Adding or removing a caller public key in authorized_keys is an SSH shell-level action for browser sessions or authorize_keys API tokens.'

export const connectionOperations: ApiOperation[] = [
  // --- Servers ---------------------------------------------------------------
  {
    method: 'GET',
    path: '/api/servers',
    tag: 'Servers',
    summary: 'List SSH servers',
    description:
      'Lists configured SSH servers with secrets redacted (`hasPassword`, `hasPrivateKey` flags).',
    access: 'read',
    responses: {
      200: {
        description:
          'Array of server rows: `{ id, name, host, port, username, authType, sshKeyId, systemKeyPath, hasPassword, hasPrivateKey, sshKey?, createdAt, updatedAt }`',
        example: [
          {
            id: 'srv_1',
            name: 'nas',
            host: '192.168.1.20',
            port: 22,
            username: 'backup',
            authType: 'key',
            sshKeyId: 'key_1',
            systemKeyPath: null,
            hasPassword: false,
            hasPrivateKey: false,
            sshKey: { id: 'key_1', name: 'nas-key' },
          },
        ],
      },
      401: { description: 'Unauthorized' },
    },
    mcp: { tool: 'list_servers' },
  },
  {
    method: 'POST',
    path: '/api/servers',
    tag: 'Servers',
    summary: 'Create an SSH server',
    description:
      'Validates credentials and stores the server. Password auth works for probes; transfers need key auth (`privateKey`, `sshKeyId` or `systemKeyPath`).',
    access: 'write',
    body: serverInputSchema,
    example: {
      name: 'nas',
      host: '192.168.1.20',
      port: 22,
      username: 'backup',
      authType: 'key',
      sshKeyId: 'key_1',
    },
    responses: {
      201: { description: 'Redacted server row (no password/privateKey)' },
      400: { description: 'Validation error, missing credentials or unusable key' },
      500: { description: 'Failed to create server' },
    },
    mcp: { tool: 'create_server' },
  },
  {
    method: 'GET',
    path: '/api/servers/{id}',
    tag: 'Servers',
    summary: 'Get an SSH server',
    description:
      'Redacted server row plus `usedByBackups: [{ id, name, roles: ["source"|"destination"] }]`.',
    access: 'read',
    params: { id: 'Server id' },
    responses: {
      200: { description: 'Server row with `hasPassword`/`hasPrivateKey`, `sshKey?` and `usedByBackups`' },
      404: { description: 'Server not found' },
    },
    mcp: { tool: 'list_servers' },
  },
  {
    method: 'PUT',
    path: '/api/servers/{id}',
    tag: 'Servers',
    summary: 'Update an SSH server (partial merge)',
    description:
      'Partial update: omitted keys keep the stored value; blank secrets keep the stored secret; explicit null clears key fields. Changing to password auth clears key fields and vice versa.',
    access: 'write',
    params: { id: 'Server id' },
    body: serverUpdateDocsSchema,
    example: { name: 'nas-2', port: 2222 },
    responses: {
      200: { description: 'Updated redacted server row' },
      400: { description: 'Validation error or unusable key' },
      404: { description: 'Server not found' },
    },
    mcp: { tool: 'update_server' },
  },
  {
    method: 'DELETE',
    path: '/api/servers/{id}',
    tag: 'Servers',
    summary: 'Delete an SSH server',
    description: 'Refuses while backup configs still reference the server.',
    access: 'write',
    params: { id: 'Server id' },
    responses: {
      200: { description: '`{ success: true }`' },
      404: { description: 'Server not found' },
      409: { description: 'Server is used by backups (`backups: [{ id, name, roles }]`)' },
    },
    mcp: { tool: 'delete_server' },
  },
  {
    method: 'POST',
    path: '/api/servers/test',
    tag: 'Servers',
    summary: 'Test server credentials without saving',
    description:
      'Ad-hoc probe: checks SSH connectivity plus rsync/scp, Docker and sqlite3 availability from form data. Denied for `read_only` tokens because the target is caller-supplied.',
    access: 'write',
    body: serverProbeDocsSchema,
    responses: {
      200: { description: 'Capability probe result (`rsyncAvailable`, `scpAvailable`, `dockerAvailable`, `sqliteAvailable`, `restrictedShell`, `success`, `message`) plus `authType`' },
      400: { description: 'Missing required fields' },
      500: { description: 'Probe failed or not in Node.js runtime' },
    },
    mcp: { none: AD_HOC_PROBE_NONE('test_server') },
  },
  {
    method: 'GET',
    path: '/api/servers/{id}/test',
    tag: 'Servers',
    summary: 'Test a stored server',
    description:
      'SSH connectivity and rsync/scp, Docker and sqlite3 capability check using the stored server credentials. Allowed for `read_only` tokens.',
    access: 'read',
    params: { id: 'Server id' },
    responses: {
      200: { description: 'Capability probe result (`rsyncAvailable`, `scpAvailable`, `dockerAvailable`, `sqliteAvailable`, `restrictedShell`, `success`, `message`) plus `authType`' },
      404: { description: 'Server not found' },
      500: { description: 'Probe failed or not in Node.js runtime' },
    },
    mcp: { tool: 'test_server' },
  },
  {
    method: 'POST',
    path: '/api/servers/{id}/test',
    tag: 'Servers',
    summary: 'Test a stored server (POST alias)',
    description:
      'Same stored-endpoint probe as `GET /api/servers/{id}/test`. Allowed for `read_only` tokens.',
    access: 'read',
    params: { id: 'Server id' },
    responses: {
      200: { description: 'Capability probe result (`rsyncAvailable`, `scpAvailable`, `dockerAvailable`, `sqliteAvailable`, `restrictedShell`, `success`, `message`) plus `authType`' },
      404: { description: 'Server not found' },
      500: { description: 'Probe failed or not in Node.js runtime' },
    },
    mcp: { tool: 'test_server' },
  },
  {
    method: 'POST',
    path: '/api/servers/{id}/exec',
    tag: 'Servers',
    summary: 'Run a command on a server',
    description:
      'Runs a shell command over SSH on a configured server. Requires `confirm: true` and the `remote_exec` permission for Bearer tokens; output is truncated at 16 000 characters.',
    access: 'remote_exec',
    params: { id: 'Server id' },
    body: serverExecSchema,
    example: { command: 'df -h /backups', confirm: true, timeoutMs: 60000 },
    responses: {
      200: {
        description:
          '`{ serverId, serverName, command, exitCode, stdout, stderr, truncated, log }`',
      },
      400: { description: 'Validation error or `confirm` missing' },
      403: { description: 'Token lacks `remote_exec`' },
      404: { description: 'Server not found' },
      500: { description: 'Command failed to run' },
    },
    mcp: { tool: 'exec_command' },
  },
  {
    method: 'POST',
    path: '/api/servers/{id}/convert-to-key',
    tag: 'Servers',
    summary: 'Switch a server to SSH key auth',
    description:
      'Generates a vault key, installs it on the server with the stored password, verifies key login and clears the stored password.',
    access: 'write',
    params: { id: 'Server id' },
    responses: {
      200: { description: '`{ serverId, sshKeyId, fingerprint }`' },
      400: { description: 'Server is not password-auth or conversion is not applicable' },
      404: { description: 'Server not found' },
      500: { description: 'Key login could not be verified' },
      502: { description: 'Could not connect or install the key' },
    },
    mcp: { tool: 'convert_server_to_key' },
  },
  {
    method: 'POST',
    path: '/api/servers/{id}/authorize-key',
    tag: 'Servers',
    summary: 'Authorize a public key on a server',
    description:
      'Adds the caller’s OpenSSH public key to the server\'s `~/.ssh/authorized_keys` using the stored credentials. Requires `authorize_keys` or `remote_exec` permission (can be combined with `read_only`).',
    access: 'authorize_keys',
    params: { id: 'Server id' },
    body: authorizeKeySchema,
    example: { publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA… agent@laptop' },
    responses: {
      200: { description: '`{ ok: true, serverId, serverName, fingerprint, status }`' },
      400: { description: 'Validation error or invalid public key' },
      403: { description: 'Token lacks `authorize_keys`/`remote_exec`' },
      404: { description: 'Server not found' },
      502: { description: 'SSH update failed' },
    },
    mcp: { none: AUTHORIZE_KEY_NONE },
  },
  {
    method: 'DELETE',
    path: '/api/servers/{id}/authorize-key',
    tag: 'Servers',
    summary: 'Remove an authorized public key from a server',
    description:
      'Removes the caller’s OpenSSH public key from the server\'s `~/.ssh/authorized_keys` using the stored credentials. Requires `authorize_keys` or `remote_exec` permission.',
    access: 'authorize_keys',
    params: { id: 'Server id' },
    body: authorizeKeySchema,
    responses: {
      200: { description: '`{ ok: true, serverId, serverName, fingerprint, status }`' },
      400: { description: 'Validation error or invalid public key' },
      403: { description: 'Token lacks `authorize_keys`/`remote_exec`' },
      404: { description: 'Server not found' },
      502: { description: 'SSH update failed' },
    },
    mcp: { none: AUTHORIZE_KEY_NONE },
  },
  {
    method: 'GET',
    path: '/api/servers/{id}/docker/volumes',
    tag: 'Docker',
    summary: 'List Docker volumes on a server',
    description: 'Lists named Docker volumes on a configured SSH server.',
    access: 'read',
    params: { id: 'Server id' },
    responses: {
      200: { description: '`{ volumes }`' },
      400: { description: 'Docker unavailable or SSH error' },
      404: { description: 'Server not found' },
    },
    mcp: { tool: 'list_docker_volumes' },
  },
  {
    method: 'GET',
    path: '/api/servers/{id}/docker/containers',
    tag: 'Docker',
    summary: 'List Docker containers on a server',
    description:
      'Lists running containers on a configured SSH server. With `volume`, also returns `volumeContainers`: running containers using that volume with their image and detected database engine (`postgres|mysql|mariadb|mongo|null`).',
    access: 'read',
    params: { id: 'Server id' },
    query: {
      volume: {
        description: 'Volume name to list its running containers and database image kind',
        schema: z.string(),
      },
    },
    responses: {
      200: { description: '`{ containers }` or, with `volume`, `{ containers, volumeContainers }`' },
      400: { description: 'Docker unavailable or SSH error' },
      404: { description: 'Server not found' },
    },
    mcp: { tool: 'list_docker_containers' },
  },
  {
    method: 'GET',
    path: '/api/servers/{id}/docker/containers/{name}/db-hints',
    tag: 'Docker',
    summary: 'Infer DB credentials for a server container',
    description:
      'Inspects a container and infers Postgres/MySQL/MariaDB engine, user, password and database from its environment. Bearer callers get `hasPassword` instead of the live password.',
    access: 'read',
    params: { id: 'Server id', name: 'Container name (URL-encoded if needed)' },
    responses: {
      200: { description: '`{ hints }`' },
      400: { description: 'Docker unavailable, container not found or SSH error' },
      404: { description: 'Server not found' },
    },
    mcp: { tool: 'get_container_db_hints' },
  },

  // --- Local Docker ----------------------------------------------------------
  {
    method: 'GET',
    path: '/api/docker/volumes',
    tag: 'Docker',
    summary: 'List Docker volumes on this host',
    description: 'Lists named volumes from the local Docker socket.',
    access: 'read',
    responses: {
      200: { description: '`{ volumes }`' },
      400: { description: 'Docker unavailable (`code` included)' },
      500: { description: 'Not in Node.js runtime' },
    },
    mcp: { tool: 'list_docker_volumes' },
  },
  {
    method: 'GET',
    path: '/api/docker/containers',
    tag: 'Docker',
    summary: 'List Docker containers on this host',
    description:
      'Lists running containers from the local Docker socket. With `volume`, also returns `volumeContainers`: running containers using that volume with their image and detected database engine (`postgres|mysql|mariadb|mongo|null`).',
    access: 'read',
    query: {
      volume: {
        description: 'Volume name to list its running containers and database image kind',
        schema: z.string(),
      },
    },
    responses: {
      200: { description: '`{ containers }` or, with `volume`, `{ containers, volumeContainers }`' },
      400: { description: 'Docker unavailable (`code` included)' },
      500: { description: 'Not in Node.js runtime' },
    },
    mcp: { tool: 'list_docker_containers' },
  },
  {
    method: 'GET',
    path: '/api/docker/containers/{name}/db-hints',
    tag: 'Docker',
    summary: 'Infer DB credentials for a local container',
    description:
      'Inspects a local container and infers database connection hints. Bearer callers get `hasPassword` instead of the live password.',
    access: 'read',
    params: { name: 'Container name (URL-encoded if needed)' },
    responses: {
      200: { description: '`{ hints }`' },
      400: { description: 'Docker unavailable or container not found' },
      500: { description: 'Not in Node.js runtime' },
    },
    mcp: { tool: 'get_container_db_hints' },
  },

  // --- S3 --------------------------------------------------------------------
  {
    method: 'GET',
    path: '/api/s3-profiles',
    tag: 'S3',
    summary: 'List S3 profiles',
    description:
      'Lists S3-compatible profiles with `secretAccessKey` removed and `hasSecretAccessKey`. Bearer/MCP callers also get a masked `accessKeyId`; cookie sessions keep the full key id for the edit form.',
    access: 'read',
    responses: {
      200: {
        description:
          'Array of `{ id, name, endpoint, region, bucket, accessKeyId, forcePathStyle, allowPrivateEndpoint, hasSecretAccessKey, createdAt, updatedAt }`',
        example: [
          {
            id: 's3_1',
            name: 'minio',
            endpoint: 'https://minio.lan',
            region: 'us-east-1',
            bucket: 'backups',
            accessKeyId: 'mini…',
            forcePathStyle: true,
            allowPrivateEndpoint: true,
            hasSecretAccessKey: true,
          },
        ],
      },
    },
    mcp: { tool: 'list_s3_profiles' },
  },
  {
    method: 'POST',
    path: '/api/s3-profiles',
    tag: 'S3',
    summary: 'Create an S3 profile',
    description:
      'Validates bucket/endpoint rules and stores the profile. Private (LAN) endpoints need `allowPrivateEndpoint: true` (with a `remote_exec` token for Bearer callers) or `ALLOW_PRIVATE_S3_ENDPOINTS=true`; loopback, link-local and metadata addresses stay refused with the checkbox alone.',
    access: 'write',
    body: s3ProfileSchema,
    example: {
      name: 'minio',
      endpoint: 'http://192.168.1.20:9000',
      region: 'us-east-1',
      bucket: 'backups',
      accessKeyId: 'minioadmin',
      secretAccessKey: 'minioadmin-secret',
      forcePathStyle: true,
      allowPrivateEndpoint: true,
    },
    responses: {
      201: { description: 'Redacted profile row' },
      400: { description: 'Validation error, invalid bucket/endpoint or blocked address' },
      403: { description: 'Bearer token without `remote_exec` tried to set `allowPrivateEndpoint`' },
    },
    mcp: { tool: 'create_s3_profile' },
  },
  {
    method: 'GET',
    path: '/api/s3-profiles/{id}',
    tag: 'S3',
    summary: 'Get an S3 profile',
    description:
      'Redacted profile row plus `usedByBackups: [{ id, name, roles: ["source"|"destination"] }]`.',
    access: 'read',
    params: { id: 'S3 profile id' },
    responses: {
      200: { description: 'Profile row with `hasSecretAccessKey` and `usedByBackups`' },
      404: { description: 'S3 profile not found' },
    },
    mcp: { tool: 'get_s3_profile' },
  },
  {
    method: 'PUT',
    path: '/api/s3-profiles/{id}',
    tag: 'S3',
    summary: 'Update an S3 profile (partial merge)',
    description:
      'Partial update: omitted keys keep the stored value; an omitted or blank `secretAccessKey` keeps the stored secret. Setting `allowPrivateEndpoint: true` on a public profile needs a `remote_exec` Bearer token. Invalidates cached S3 clients.',
    access: 'write',
    params: { id: 'S3 profile id' },
    body: s3ProfileUpdateDocsSchema,
    example: { bucket: 'backups-v2', forcePathStyle: false },
    responses: {
      200: { description: 'Updated redacted profile row' },
      400: { description: 'Validation error or invalid bucket/endpoint' },
      403: { description: 'Bearer token without `remote_exec` tried to enable `allowPrivateEndpoint`' },
      404: { description: 'S3 profile not found' },
    },
    mcp: { tool: 'update_s3_profile' },
  },
  {
    method: 'DELETE',
    path: '/api/s3-profiles/{id}',
    tag: 'S3',
    summary: 'Delete an S3 profile',
    description: 'Refuses while backup configs still reference the profile.',
    access: 'write',
    params: { id: 'S3 profile id' },
    responses: {
      200: { description: '`{ success: true }`' },
      404: { description: 'S3 profile not found' },
      409: { description: 'Profile is used by backups (`backups: [{ id, name, roles }]`)' },
    },
    mcp: { tool: 'delete_s3_profile' },
  },
  {
    method: 'POST',
    path: '/api/s3-profiles/test',
    tag: 'S3',
    summary: 'Test S3 credentials without saving',
    description:
      'Ad-hoc probe with caller-supplied endpoint/credentials. Denied for `read_only` tokens; `allowPrivateEndpoint: true` needs `remote_exec` for Bearer callers.',
    access: 'write',
    body: s3ProfileSchema,
    responses: {
      200: { description: '`{ success: true, message: "S3 connection OK" }`' },
      400: { description: 'Validation error or connection failed' },
      403: { description: 'Bearer token without `remote_exec` tried to enable `allowPrivateEndpoint`' },
    },
    mcp: { none: AD_HOC_PROBE_NONE('test_s3_profile') },
  },
  {
    method: 'GET',
    path: '/api/s3-profiles/{id}/test',
    tag: 'S3',
    summary: 'Test a stored S3 profile',
    description: 'Probes the stored profile credentials. Allowed for `read_only` tokens.',
    access: 'read',
    params: { id: 'S3 profile id' },
    responses: {
      200: { description: '`{ success: true, message: "S3 connection OK" }`' },
      400: { description: 'Validation error or connection failed' },
      404: { description: 'S3 profile not found' },
    },
    mcp: { tool: 'test_s3_profile' },
  },

  // --- Git -------------------------------------------------------------------
  {
    method: 'GET',
    path: '/api/git-repos',
    tag: 'Git',
    summary: 'List Git repositories',
    description: 'Lists Git sources with the referenced SSH key metadata (no secrets).',
    access: 'read',
    responses: {
      200: {
        description:
          'Array of `{ id, name, url, sshKeyId, sshKey: { id, name } | null, createdAt, updatedAt }`',
        example: [
          {
            id: 'git_1',
            name: 'dotfiles',
            url: 'git@github.com:acme/dotfiles.git',
            sshKeyId: 'key_1',
            sshKey: { id: 'key_1', name: 'git-deploy' },
          },
        ],
      },
    },
    mcp: { tool: 'list_git_repos' },
  },
  {
    method: 'POST',
    path: '/api/git-repos',
    tag: 'Git',
    summary: 'Create a Git repository',
    description:
      'Validates the Git URL and stores the repository. SSH URLs require a stored SSH key; public HTTPS URLs may omit it.',
    access: 'write',
    body: gitRepoSchema,
    example: {
      name: 'dotfiles',
      url: 'git@github.com:acme/dotfiles.git',
      sshKeyId: 'key_1',
    },
    responses: {
      201: { description: 'Git repository row' },
      400: { description: 'Validation error or unusable SSH key' },
    },
    mcp: { tool: 'create_git_repo' },
  },
  {
    method: 'GET',
    path: '/api/git-repos/{id}',
    tag: 'Git',
    summary: 'Get a Git repository',
    description:
      'Repository row plus `usedByBackups: [{ id, name, roles: ["source"] }]`.',
    access: 'read',
    params: { id: 'Git repository id' },
    responses: {
      200: { description: 'Git repository row with `sshKey?` and `usedByBackups`' },
      404: { description: 'Git repository not found' },
    },
    mcp: { tool: 'get_git_repo' },
  },
  {
    method: 'PUT',
    path: '/api/git-repos/{id}',
    tag: 'Git',
    summary: 'Update a Git repository (partial merge)',
    description:
      'Partial update: omitted keys keep the stored value; `sshKeyId: null` clears the key. Changing the URL removes the cached bare mirror.',
    access: 'write',
    params: { id: 'Git repository id' },
    body: gitRepoUpdateDocsSchema,
    example: { name: 'dotfiles-main', url: 'https://github.com/acme/dotfiles.git', sshKeyId: null },
    responses: {
      200: { description: 'Updated Git repository row with `sshKey?`' },
      400: { description: 'Validation error or unusable SSH key' },
      404: { description: 'Git repository not found' },
    },
    mcp: { tool: 'update_git_repo' },
  },
  {
    method: 'DELETE',
    path: '/api/git-repos/{id}',
    tag: 'Git',
    summary: 'Delete a Git repository',
    description: 'Removes the cached bare mirror and refuses while backups still reference the repo.',
    access: 'write',
    params: { id: 'Git repository id' },
    responses: {
      200: { description: '`{ success: true }`' },
      404: { description: 'Git repository not found' },
      409: { description: 'Repository is used by backups (`backups: [{ id, name, roles }]`)' },
    },
    mcp: { tool: 'delete_git_repo' },
  },
  {
    method: 'POST',
    path: '/api/git-repos/test',
    tag: 'Git',
    summary: 'Test a Git URL without saving',
    description:
      'Ad-hoc `ls-remote` probe with caller-supplied URL. Denied for `read_only` tokens.',
    access: 'write',
    body: gitRepoSchema,
    responses: {
      200: { description: '`{ success: true, message, refCount }`' },
      400: { description: 'Validation error, missing SSH key or clone probe failed' },
    },
    mcp: { none: AD_HOC_PROBE_NONE('test_git_repo') },
  },
  {
    method: 'GET',
    path: '/api/git-repos/{id}/test',
    tag: 'Git',
    summary: 'Test a stored Git repository',
    description: 'Runs `ls-remote` using the stored repository URL and key. Allowed for `read_only` tokens.',
    access: 'read',
    params: { id: 'Git repository id' },
    responses: {
      200: { description: '`{ success: true, message, refCount }`' },
      400: { description: 'Probe failed' },
      404: { description: 'Git repository not found' },
    },
    mcp: { tool: 'test_git_repo' },
  },

  // --- SSH keys --------------------------------------------------------------
  {
    method: 'GET',
    path: '/api/ssh-keys',
    tag: 'SSH keys',
    summary: 'List SSH keys',
    description:
      'Lists stored SSH keys without PEM material (`hasPrivateKeyContent` only) plus usage. `includeSystem=true` also scans this host\'s `~/.ssh` for key pairs.',
    access: 'read',
    query: {
      includeSystem: {
        description: 'Set to `true` to include keys found in `~/.ssh`',
        schema: z.enum(['true', 'false']),
      },
    },
    responses: {
      200: {
        description:
          '`{ storedKeys: [{ id, name, privateKeyPath?, publicKeyPath?, hasPrivateKeyContent, provisional, inUse, usedByServers, usedByGitRepos }], systemKeys: [{ name, privateKeyPath, publicKeyPath? }] }`',
        example: {
          storedKeys: [
            {
              id: 'key_1',
              name: 'nas-key',
              privateKeyPath: null,
              publicKeyPath: null,
              hasPrivateKeyContent: true,
              provisional: false,
              inUse: true,
              usedByServers: [{ id: 'srv_1', name: 'nas' }],
              usedByGitRepos: [],
            },
          ],
          systemKeys: [],
        },
      },
    },
    mcp: { tool: 'list_ssh_keys' },
  },
  {
    method: 'POST',
    path: '/api/ssh-keys',
    tag: 'SSH keys',
    summary: 'Create an SSH key from key material or a path',
    description:
      'Validates the private key with ssh-keygen before storing it. Provide `privateKeyContent` or `privateKeyPath`, not both. Creating keys by pasting material is browser-only; agents should use `POST /api/ssh-keys/generate`.',
    access: 'write',
    body: sshKeyCreateSchema,
    responses: {
      201: { description: 'Redacted SSH key row (`hasPrivateKeyContent`)' },
      400: { description: 'Validation error, both/neither source given or unusable key' },
    },
    mcp: { none: SSH_KEY_MATERIAL_NONE },
  },
  {
    method: 'POST',
    path: '/api/ssh-keys/generate',
    tag: 'SSH keys',
    summary: 'Generate an Ed25519 SSH key',
    description:
      'Creates a stored Ed25519 key and returns its public key plus a paste-on-host `authorized_keys` install command.',
    access: 'write',
    body: sshKeyGenerateSchema,
    example: { name: 'agent-key' },
    responses: {
      201: {
        description:
          '`{ id, name, publicKey, installCommand, provisional, createdAt, updatedAt }`',
        example: {
          id: 'key_2',
          name: 'agent-key',
          publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA… lazybackup:agent-key',
          installCommand:
            'mkdir -p ~/.ssh && chmod 700 ~/.ssh && printf \'%s\\n\' \'ssh-ed25519 AAAA…\' >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys',
          provisional: false,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      },
      400: { description: 'Validation error' },
    },
    mcp: { tool: 'generate_ssh_key' },
  },
  {
    method: 'GET',
    path: '/api/ssh-keys/{id}',
    tag: 'SSH keys',
    summary: 'Get an SSH key',
    description:
      'Returns key metadata (never PEM material) plus `usedByServers` and `usedByGitRepos`.',
    access: 'read',
    params: { id: 'SSH key id' },
    responses: {
      200: { description: 'Redacted SSH key row with usage lists' },
      404: { description: 'SSH key not found' },
    },
    mcp: { tool: 'get_ssh_key' },
  },
  {
    method: 'PUT',
    path: '/api/ssh-keys/{id}',
    tag: 'SSH keys',
    summary: 'Update an SSH key',
    description:
      'Partial update: omitted/blank material keeps the stored key; new content replaces a stored path and vice versa; unused name/publicKeyPath changes are allowed.',
    access: 'write',
    params: { id: 'SSH key id' },
    body: sshKeyUpdateSchema,
    responses: {
      200: { description: 'Updated redacted SSH key row' },
      400: { description: 'Validation error, both sources given or unusable key' },
      404: { description: 'SSH key not found' },
    },
    mcp: { none: SSH_KEY_MATERIAL_NONE },
  },
  {
    method: 'DELETE',
    path: '/api/ssh-keys/{id}',
    tag: 'SSH keys',
    summary: 'Delete an SSH key',
    description: 'Refuses while servers or Git repositories still reference the key.',
    access: 'write',
    params: { id: 'SSH key id' },
    responses: {
      200: { description: '`{ success: true }`' },
      404: { description: 'SSH key not found' },
      409: { description: 'Key is used (`servers`, `gitRepos`)' },
    },
    mcp: { tool: 'delete_ssh_key' },
  },
  {
    method: 'GET',
    path: '/api/ssh-keys/{id}/install-command',
    tag: 'SSH keys',
    summary: 'Get the authorized_keys install command',
    description:
      'Re-derives the public key from the stored private key and returns a paste-on-host install command.',
    access: 'read',
    params: { id: 'SSH key id' },
    responses: {
      200: { description: '`{ id, name, publicKey, installCommand }`' },
      400: { description: 'No private key material, unreadable key file or unparseable key' },
      404: { description: 'SSH key not found' },
    },
    mcp: { tool: 'get_ssh_key_install_command' },
  },
]
