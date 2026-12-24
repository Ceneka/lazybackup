import { authAllowsRemoteExec, authAllowsWrite, resolveAuth } from '@/lib/auth'
import { APP_VERSION } from '@/lib/app-version'
import { registerLazyBackupTools } from '@/lib/mcp/register'
import { createMcpHandler } from 'mcp-handler'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/**
 * Streamable HTTP MCP endpoint.
 * Auth: same as /api/* — session cookie or Authorization: Bearer <api-token>
 * (enforced here and in middleware).
 */
async function handle(req: Request) {
  const resolved = await resolveAuth(
    req.headers.get('cookie'),
    req.headers.get('authorization')
  )
  if (!resolved.authorized) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const actor = resolved.apiToken
    ? { tokenId: resolved.apiToken.id, tokenName: resolved.apiToken.name }
    : resolved.via === 'session'
      ? { tokenName: 'session' }
      : undefined

  const canRemoteExec = authAllowsRemoteExec(resolved)
  const canWrite = authAllowsWrite(resolved)

  const writeHint = canWrite
    ? `Verify with test_server / test_database before create_backup when possible.
Use list_backups / get_dashboard / get_status to inspect state; validate_backup to probe endpoints; run_backup to start jobs.
Destructive tools (delete_*, restore_history${canRemoteExec ? ', exec_command' : ''}) require confirm=true.
${
  canRemoteExec
    ? 'exec_command and changing pre/post/on-failure backup commands require the API token remote_exec permission (or a browser session). Prefer exec_command for one-off shell instead of abusing backup commands.'
    : 'This token cannot run remote shell (no remote_exec); changing pre/post/on-failure backup commands is also blocked.'
}`
    : `This connection is read_only: only inspect/list tools and validate_backup are available (mutating and ad-hoc probe tools are omitted or denied).
Use list_backups / get_dashboard / get_status to inspect state; validate_backup to probe stored endpoints.`

  const requestHandler = createMcpHandler(
    (server) => {
      registerLazyBackupTools(server, { actor, canRemoteExec, canWrite, via: resolved.via })
    },
    {
      serverInfo: {
        name: 'lazybackup',
        version: APP_VERSION,
      },
      instructions: `You are connected to LazyBackup, a self-hosted From→To backup manager.
Never invent server, volume, container, S3 profile, Git repository, SSH key or peer names/ids — call find_server, list_docker_volumes, list_docker_containers, get_container_db_hints, list_s3_profiles, list_git_repos, list_ssh_keys first.
Call get_backup_schema for every field create_backup accepts, and get_history_stats / get_storage / get_backup_storage for monitoring.
${writeHint}`,
    }
  )

  return requestHandler(req)
}

export { handle as GET, handle as POST, handle as DELETE }
