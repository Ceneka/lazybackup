# LazyBackup docs

| Doc | What's inside |
|-----|---------------|
| [Install](./install.md) | Prerequisites, Docker / Compose, Unraid and TrueNAS, manual install, upgrading |
| [Using LazyBackup](./usage.md) | From first login to restore, step by step |
| [Features](./features.md) | Full feature reference |
| [Configuration](./configuration.md) | Environment variables |
| [Security](../SECURITY.md) | Hardening checklist, operator notes, reporting vulnerabilities |
| [Docker volumes](./docker-volumes.md) | Backing up volumes, same-host setups, restore behaviour |
| [Bro Space](./bro-space.md) | Peer storage with a friend, LazyBro, Tailscale behind CGNAT |
| [MCP and API tokens](./mcp.md) | Connecting agents, token permissions, Prometheus metrics |
| [Notifications](./notifications.md) | Failure webhooks and success pings |
| [HTTP API](./api.md) | Quick start, token permissions, errors, partial updates and conventions |
| [HTTP API reference](./api-reference.md) | Every REST operation with parameters, fields, curl examples and responses (generated) |
| [Bun 1.5 AOT evaluation](./bun-1.5-aot.md) | Research note: AOT in LazyBro (adopted) and in the LazyBackup server (parked), with sizes and a checklist |

Release notes live in [CHANGELOG.md](../CHANGELOG.md); contributor setup in
[CONTRIBUTING.md](../CONTRIBUTING.md) and [AGENTS.md](../AGENTS.md).
