# LazyBackup landing

Marketing site for [LazyBackup](https://github.com/Ceneka/lazybackup) — static Next.js export served at [lazy.zic.ar](https://lazy.zic.ar).

## Develop

```bash
cd landing
bun install
bun run dev
```

## Build (Cloudflare Pages)

Keep the Pages build the same as the old standalone repo; only set the project root to this folder:

| Setting | Value |
|---------|--------|
| **Root directory** | `landing` |
| **Build command** | `bun install && bun run build` |
| **Output directory** | `out` |

(`npm ci && npm run build` also works if you prefer npm.)

The app uses `output: "export"` so the build produces a static `out/` directory.

**When it deploys:** automatic production deployments are **off** in the Pages project, so pushing
`main` does not publish the site. It goes live on each `v*` release (CI `deploy-landing` job after the
GitHub Release) or when you run **Actions → Deploy landing** by hand. Both call the Pages deploy hook
stored in the `CF_PAGES_DEPLOY_HOOK` secret ([`.github/workflows/deploy-landing.yml`](../.github/workflows/deploy-landing.yml)).

## Changelog

Repo-root [`CHANGELOG.md`](../CHANGELOG.md) is the single source of truth.
`prebuild` runs `bun run sync-changelog`, which parses Keep a Changelog sections
into `src/lib/changelog.ts` for `/changelog`. Regenerate anytime with:

```bash
bun run sync-changelog
```

(Requires the monorepo checkout so `../CHANGELOG.md` exists — Cloudflare Pages
Root directory = `landing` still has the parent repo on disk.)

## Routes

- `/` — product landing
- `/from/<site>` — same page as `/` (canonical `/`), one path per place we post a link, so visits can be told apart in Cloudflare Web Analytics (it drops query strings, so `utm_*` does not work). Add new ones in `src/app/from/[site]/page.tsx`
- `/features` — detailed feature walkthrough
- `/compare` — LazyBackup vs rsync/cron (and briefly Restic/Borg/Duplicati)
- `/bro` — Bro Space: offsite backups at a friend's place, recovery kit, limits
- `/changelog` — user-facing release notes (from repo `CHANGELOG.md`)
- `/blog` — guides and product notes
- `/blog/test-docker-backup-restore` — how to test that volume, Postgres, MySQL and folder backups restore (manual steps, script, LazyBackup)
- `/blog/lazybackup-0-11-0-data-safety` — v0.11.0 empty-source protection, safer retention and restores, resent alerts
- `/blog/lazybackup-0-10-0-restore-tests` — v0.10.0 restore tests, Browse files, verify/repair and metadata preservation
- `/blog/lazybackup-0-5-0-bro-recovery` — v0.5.0 Bro Space recovery kit, incremental storage, guest controls
- `/blog/lazybackup-0-3-0-ui-ux` — v0.3.0 UI/UX release (health, restores, settings)
- `/blog/introducing-lazybackup` — product presentation
- `/blog/age-vault-recovery` — age vault export, recovery recipients, disaster restore
- `/blog/easily-backup-docker-database` — Docker DB dump howto
- `/blog/failure-webhooks-discord-ntfy-kuma` — Discord / ntfy / Uptime Kuma webhooks
- `/blog/database-dumps-to-s3` — Postgres/MySQL dumps to MinIO/R2/B2/AWS
- `/blog/bro-space-pairing-lazybro` — Bro Space invite + LazyBro / mailbox walkthrough
- `/blog/manage-backups-with-mcp` — MCP / API tokens for agents

Posts live in `src/lib/blog/posts.ts` (typed blocks; easy to extend). SEO: `src/app/sitemap.ts`, `src/app/robots.ts`, and `metadataBase` in `layout.tsx` (canonical + Open Graph / Twitter).

## Screenshots

`public/screenshots/*.png` feed the home gallery and blog posts. They come from
fake demo data in [`src/lib/db/seed-demo.ts`](../src/lib/db/seed-demo.ts) and a
**disposable** dev database — never point this at your real instance. The shot
list (file, path, theme, viewport, waits, UI actions) lives in
[`scripts/screenshots.config.ts`](./scripts/screenshots.config.ts); the runner is
[`scripts/capture-screenshots.ts`](./scripts/capture-screenshots.ts).

The runner locks the fresh instance with a demo app password (`SHOTS_PASSWORD`,
default `lazybackup-demo-screenshots`) and logs in, so Status shows a protected
install; seeds via `POST /api/seed`; replaces the scratch storage path with
`/backups` in the rendered text (`DISPLAY_STORAGE_ROOT`, screenshot-only);
switches light/dark through the theme
storage key, mocks the probes that would otherwise hit fake hosts (Docker
containers, SSH test, DB test), and waits for real content. It writes light
1440×900 PNGs (Database form shots are 984×974). Specs with `mobile: true`
(`mobile-*.png`) emulate a phone: 390×844 viewport, touch, mobile UA, rendered
at 3× (1170×2532).

After capturing, `scripts/compose-mockups.ts` (same `bunx` command, swap the
script name) frames the raw shots into marketing images: `mockup-hero.png` /
`mockup-hero-dark.png` (browser window + phone) and `mockup-phones.png` (three
phones), 3200×2000. Finish with `bun scripts/compress-screenshots.ts` (from
`landing/`, no browser needed): it palette-quantizes every PNG in place with the
`sharp` copy Next.js installs, roughly 60% smaller, and keeps a file untouched
when that would not shrink it. The README copies in `docs/screenshots/` are
plain copies of the compressed files.

Start a throwaway dev instance from the repo root:

```bash
S=$(mktemp -d)   # fresh every run; never reuse your real data.db
mkdir -p $S/backups $S/keys
DATABASE_URL=file:$S/shots.db BACKUP_STORAGE_PATH=$S/backups \
SSH_KEYS_PATH=$S/keys PORT=3917 bun run dev -- --port 3917
```

Then capture from `landing/` (Playwright comes from `bunx`, no dependency added):

```bash
cd landing
BASE_URL=http://localhost:3917 bunx --package playwright -- \
  sh -c 'NODE_PATH="$(dirname "$(dirname "$(command -v playwright)")")" bun scripts/capture-screenshots.ts'
```

The `NODE_PATH` line lets the script import Playwright from the `bunx` cache.
Override `PLAYWRIGHT_CHROMIUM_EXECUTABLE=/path/to/chrome` if the cached Chromium
build is missing. On machines without the browser's system libraries
(`libatk-1.0.so.0` and friends), run the capture inside the matching
`mcr.microsoft.com/playwright:v<version>-noble` image with `--network host`
instead. `SHOTS=dashboard,history` captures only those files while
iterating. The Bro shots (`bro-space`, `bro-invite-wizard`,
`bro-recovery-kit`, `bro-retention`) and `history-incremental` need the seed's
Bro friend and versioned runs; `bro-retention` is 984×1920 and scrolls to
the Versions and cleanup section with the restore-point presets. Stop the dev server when done; the disposable DB and storage path keep
`data.db` and the repo `backups/` untouched. The seed only writes demo placeholder
files when `BACKUP_STORAGE_PATH` is set, and cleans only its own marked fixture
directories on re-runs. Those fixtures include a versioned WordPress folder tree
for `browse-files` / `mobile-browse-files`, a passed PostgreSQL restore test
(`restore-test`) and passed quick/deep dedup checks on the deduplicated Git
mirror backup (`dedup-verify`).

### LazyBro app shots

The LazyBro screenshots (`lazybro-setup`, `lazybro-overview`, `lazybro-my-backups`,
`lazybro-settings`) are captured by
[`scripts/capture-lazybro.ts`](./scripts/capture-lazybro.ts) from the real LazyBro
app (`bro/`) paired with a disposable LazyBackup instance. Start the disposable
instance as above with `ALLOW_PRIVATE_PEER_URLS=true` added (LazyBro refuses
localhost invite URLs, so the runner derives a LAN address for this machine, or
uses `INVITER_URL` if set), then start LazyBro from source against fresh scratch
dirs:

```bash
cd bro
LAZYBRO_DATA_DIR=$S/bro LAZYBRO_SHARE_DIR=$S/bro-share LAZYBRO_PORT=3790 \
  LAZYBRO_AUTOSTART=1 LAZYBRO_UPDATE_CHECK=0 bun run src/main.ts
```

Then capture from `landing/` (empty `$S` so the setup screen is real; the runner
creates the invite as "Sam", pairs "Alex", finishes the guided onboarding,
backs up two fake folders each way, masks the scratch paths, and writes
1280×820 @2x PNGs):

```bash
cd landing
BASE_URL=http://localhost:3917 LAZYBRO_URL=http://127.0.0.1:3790 \
  bunx --package playwright -- \
  sh -c 'NODE_PATH="$(dirname "$(dirname "$(command -v playwright)")")" \
  bun scripts/capture-lazybro.ts'
```

If you run this inside a Playwright Docker image instead, mount `landing/`, the
Bun binary, and the scratch `$S` at the same path inside the container
(`-v $S:$S`) so the host and LazyBro processes see the fake source folders the
script writes. Finish with `bun scripts/compress-screenshots.ts`.

