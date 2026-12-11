# MCP and API tokens

Connect Cursor, Claude, VS Code, or other MCP clients to this instance:

1. **Lock the instance** with an app password or passkey. Tokens cannot be minted on an unprotected instance.
2. Open **Settings → API**, create a token, and copy it immediately (shown once). Creating a token requires a fresh step-up — your **current password** or a **passkey check**.
3. Use **Add to Cursor** / **Add to VS Code**, or copy `mcp.json` / Claude config / Claude Code CLI.

Example `mcp.json` (replace host and token):

```json
{
  "mcpServers": {
    "lazybackup": {
      "url": "https://your-host/mcp",
      "headers": {
        "Authorization": "Bearer lb_…"
      }
    }
  }
}
```

Tokens can manage backups and servers. **Remote shell** (`exec_command` / `POST /api/servers/:id/exec`) and **setting or changing pre-backup commands** require the opt-in **Allow remote command execution** permission (browser sessions always have it). Prefer HTTPS or a trusted LAN. Revoke tokens anytime from the same Settings tab. Destructive MCP tools (`delete_*`, `restore_history`, `exec_command`) require `confirm: true`.

An **authorize_keys** token may add/remove its own OpenSSH public key in a server's
`~/.ssh/authorized_keys` (`POST|DELETE /api/servers/:id/authorize-key`). It can be combined with
`read_only` and is implied by `remote_exec`; treat it as **shell-level access** to that server.
Each call is audited with the key fingerprint.

A **read_only** token can list/inspect, run `validate_backup`, and test endpoints that are already stored (by id). It cannot create/run/delete backups, cannot call ad-hoc probe endpoints that accept a caller-supplied host or URL (`POST /api/servers/test`, `/api/s3-profiles/test`, `/api/git-repos/test`, `/api/backups/database/test`, MCP `test_database`) — those would otherwise be usable for SSRF / port scanning. Registering a new passkey also requires a fresh password/passkey check.
