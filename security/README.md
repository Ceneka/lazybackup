# Security advisories

LazyBackup reads this file at runtime to warn operators when the version they
run is affected by a known security issue. The file is fetched (with the normal
update check, one request per ~24 h, 5 s timeout) from:

```
https://raw.githubusercontent.com/Ceneka/lazybackup/main/security/advisories.json
```

Nothing is sent to that URL beyond a plain `GET`; there is no telemetry.
`DISABLE_UPDATE_CHECK=true` turns the fetch off completely.

## Format

```json
{
  "advisories": [
    {
      "id": "LB-2026-001",
      "severity": "high",
      "summary": "Restore path can escape the destination root",
      "affected": "<0.8.1",
      "fixed": "0.8.1",
      "url": "https://github.com/Ceneka/lazybackup/security/advisories/GHSA-…"
    }
  ]
}
```

| Field | Rules |
|-------|-------|
| `id` | Stable, unique, human-readable (e.g. `LB-2026-001`). Duplicates keep the first entry. |
| `severity` | `low`, `medium`, `high` or `critical`. High/critical turn the Status check red; low/medium show a warning. |
| `summary` | One short sentence shown in the dashboard banner and Status. |
| `affected` | Semver range with plain comparator tokens: `<0.8.0`, `<=0.8.0`, `>=0.7.0 <0.8.0`. Caret/tilde/wildcards are ignored, not guessed. |
| `fixed` | First release without the issue, `X.Y.Z`. |
| `url` | Advisory page (`https://…`). Missing or non-HTTP URLs are dropped. |

An entry with any invalid field is ignored as a whole — a malformed advisory
must never break the check, and a wrong match is worse than a missing one.

## Adding an advisory

1. Add the entry to `advisories.json` with an `affected` range that covers every
   released version still carrying the issue, and the first `fixed` version.
2. `url` should point at a GitHub Security Advisory (preferred) or a section in
   the release notes.
3. Keep the list chronological; entries stay until every affected release is
   far outside any support window. Removing an old entry does not change any
   installed version.
4. **Release skill:** when cutting a release that fixes a security issue, add
   (or update) the advisory *before* tagging, set `fixed` to the version being
   released, and mention it under `### Security` in `CHANGELOG.md`. New
   advisories are fetched by every instance on its next 24 h check, so no
   client update is needed to see them.

The running app matches `affected` against `package.json`'s version. Affected
advisories appear as a non-dismissible dashboard warning, a Status check
(critical for high/critical, warn for low/medium), in `GET /api/version` under
`advisories`, in `GET /api/status`, and as the
`lazybackup_security_advisories_affecting` Prometheus gauge.
