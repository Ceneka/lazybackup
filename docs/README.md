# LazyBackup docs

| Doc | What's inside |
|-----|---------------|
| [Install](./install.md) | Prerequisites, Docker / Compose, Unraid and TrueNAS, manual install, upgrading |
| [Using LazyBackup](./usage.md) | First backup → restore test → alerts, step by step |
| [Features](./features.md) | Full feature reference |
| [Configuration](./configuration.md) | Environment variables |
| [Operations](./operations.md) | Move to another host, update and roll back, recover with only an age key, take your data out |
| [Troubleshooting](./troubleshooting.md) | A run failed, common errors, lost password, UTC default timezone |
| [Security](../SECURITY.md) | Hardening checklist, operator notes, reporting vulnerabilities |
| [S3-compatible storage](./s3.md) | Profiles, private endpoints and the minimal permissions policy |
| [Docker volumes](./docker-volumes.md) | Backing up volumes, same-host setups, restore behaviour |
| [Bro Space](./bro-space.md) | Peer storage with a friend, LazyBro, Tailscale behind CGNAT |
| [MCP and API tokens](./mcp.md) | Connecting agents, token permissions, Prometheus metrics |
| [Notifications](./notifications.md) | Failure webhooks and success pings |
| [HTTP API](./api.md) | Quick start, token permissions, errors, partial updates and conventions |
| [HTTP API reference](./api-reference.md) | Every REST operation with parameters, fields, curl examples and responses (generated) |
| [Bun 1.5 AOT evaluation](./bun-1.5-aot.md) | Research note: AOT in LazyBro (adopted) and in the LazyBackup server (parked), with sizes and a checklist |

Release notes live in [CHANGELOG.md](../CHANGELOG.md); contributor setup in
[CONTRIBUTING.md](../CONTRIBUTING.md) and [AGENTS.md](../AGENTS.md).
