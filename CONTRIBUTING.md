# Contributing

Thanks for contributing to LazyBackup (MIT, self-hosted).

## Dev setup

```bash
bun install
cp .env.example .env   # adjust as needed
bun run db:migrate
bun run dev
```

```bash
bun run dev          # Start dev server
bun run lint         # ESLint
bun test --isolate   # Unit tests (CI mode; --isolate avoids process-wide Bun mocks)
bun run test:docker  # Alpine unit tests + production image smoke (musl / GHCR parity)
bun run build        # Production build
```

`bun install` wires a pre-push hook that runs `bun test --randomize --isolate` and `bun run build`.

`test:docker` builds the Alpine image, runs `bun test` inside it, then starts the production image and hits `/api/health` (migrations + `@libsql` natives). Use this when changing Docker/native deps so host `bun run dev` success doesn't hide Alpine failures.

See [AGENTS.md](./AGENTS.md) for architecture notes and [docs/](./docs/) for user-facing docs.

## Tech stack

- **Frontend:** Next.js 15, React 19, Tailwind CSS, shadcn/ui, TanStack Query
- **Backend:** Next.js API routes, Zod
- **Database:** SQLite (libSQL) with Drizzle ORM
- **Transfer:** rsync (preferred) with scp fallback; S3 via AWS SDK
- **Runtime:** Bun (image and CI); the Next process also runs on Node 20+ with `bun` on `PATH`

## Pull requests

- Keep diffs focused; match existing Bun / Next.js / Drizzle / TanStack Query patterns.
- Prefer extending hooks in `src/lib/hooks/` over ad-hoc `fetch` in pages.
- Add or update tests when changing notify, retention, auth, or other pure helpers.
- Do not commit secrets (`.env`, keys, tokens).

## Issues

Use the Bug report or Feature request templates. Include version/image tag and redacted logs for bugs.

## Scope

LazyBackup is self-hosted. Features that assume a hosted SaaS control plane are out of scope unless they clearly help operators running their own instance.

## Acknowledgements

Built on [Next.js](https://nextjs.org/), [Drizzle ORM](https://orm.drizzle.team/),
[Tailwind CSS](https://tailwindcss.com/) and [shadcn/ui](https://ui.shadcn.com/).
