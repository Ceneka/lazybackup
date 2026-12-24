---
name: api-sync
description: Keep the REST API, MCP tools, OpenAPI spec and API docs in step with a change. Use whenever you add, change or remove an API route, a request field, a backup config column, a setting, a token permission, or anything a user can do in the UI, and when `coverage.test.ts` or `bun run docs:api --check` fails. Also when asked to "update the API/MCP" or "is the API documented".
---

# Keep REST, MCP and the docs in step

Anything a user can do in the UI goes through `/api/*`. An agent should be able
to do it too, over REST or MCP, unless there is a stated reason not to.

## Where things live

| What | Where |
|------|-------|
| Business logic for a write | one shared service in `src/lib/<area>/`, called by the route **and** the MCP op |
| Request schema | Zod, in `src/lib/<area>/` (never inline in `route.ts`) |
| Registry: every route and method, who may call it, its MCP tool | `src/lib/api/openapi/operations/<area>.ts` |
| MCP tools | `src/lib/mcp/register.ts` (schema, description), `operations.ts` / `discovery.ts` (logic) |
| Generated, never edit | `docs/api-reference.md`, the tools table in `docs/mcp.md` |
| Served | `GET /api/openapi.json` |

## When you change something

1. **Logic once.** Put it in the shared service. Never copy it into the MCP op:
   a copy with its own `schema.parse` is how `update_backup` came to reset
   fields the caller had omitted.
2. **Updates merge.** Omitted keeps the stored value, `null` clears it, a blank
   secret keeps the stored secret. A create default must not apply on update.
3. **Registry.** Add or edit the operation: summary, `access`, query, body (the
   schema the route parses), responses, an example if people will call it by hand.
4. **MCP decision.** Set `mcp: { tool }` or `mcp: { none: 'reason' }`.
   - Default to a tool for reads and everyday operations.
   - No tool for encryption keys, Bro Space, API tokens, sign-in, settings
     writes, or probes of a host the caller supplies.
   - Reads and tests of stored endpoints are always registered; writes go inside
     `if (canWrite)` and call `denyIfReadOnly` + `audited`; deletes and restores
     need `confirm: true`; shell-like power needs `remote_exec`.
   - Redact with `lib/api/redact.ts`. No passwords, private keys or S3 secrets.
   - A new backup field needs no new tool (`create_backup` / `update_backup`
     take the full config), but say it in `BACKUP_GUIDE` if an agent has to know.
5. **Permissions.** A new non-GET route is refused for `read_only` tokens unless
   `isReadOnlyApiException` allows it. A static route also goes in
   `API_METHOD_ALLOW`. Keep `access` in the registry equal to what is enforced.
6. **Regenerate and test.**

   ```bash
   bun run docs:api
   bun test --isolate src/lib/api src/lib/mcp
   bunx tsc --noEmit
   ```

7. **Prose.** Behaviour a table cannot explain goes in `docs/api.md` or
   `docs/mcp.md`; the internals in `AGENTS.md`; the user-facing line in
   `CHANGELOG.md` under `[Unreleased]`.

## What the tests catch, and what they do not

`src/lib/api/openapi/coverage.test.ts` fails when a route has no registry entry,
a registry entry or tool name no longer exists, a tool is not listed, a route
reads a body without documenting it, or the generated docs are stale. It runs in
CI and in the pre-push hook.

Check these yourself, because no test can:

- a query parameter, response field or status code you added is described;
- `access` matches a check made inside the route;
- the tool description tells an agent when to use it and what comes back;
- the `none` reason is still true.
