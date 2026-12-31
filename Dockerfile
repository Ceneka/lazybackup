# Build + run on Alpine so native packages resolve musl binaries.
# Keep this pinned to the same Bun as CI (setup-bun in ci.yml). Bump both
# together: oven/bun:1-alpine floated to 1.4.2 once, which segfaulted
# `bun test` on musl, so the docker-alpine job re-tests every bump.
FROM oven/bun:1.4.5-alpine AS base

FROM base AS builder-dependencies
WORKDIR /app
COPY package.json bun.lock* ./
RUN bun install --frozen-lockfile

# Unit tests on Alpine/musl (same libc as the published image).
FROM builder-dependencies AS test
WORKDIR /app
# GNU tar: incremental dedup tests build tar fixtures with --format=gnu, which
# BusyBox tar rejects (real source servers need GNU tar for that path too).
RUN apk add --no-cache openssh-client rsync git sqlite tar
COPY . /app
# The root run also picks up bro/ tests, which import LazyBro-only packages.
RUN cd bro && bun install --frozen-lockfile
ENV DATABASE_URL=file:/tmp/lazybackup-test.db
# Not --isolate: Bun 1.4.4 on musl segfaults intermittently in isolate mode on
# CI runners. Test files must not leak mocks (see AGENTS.md → Tests).
CMD ["bun", "test"]

FROM builder-dependencies AS builder
WORKDIR /app
COPY . /app
# Writable SQLite URL for the build: bundling/collecting routes loads @/lib/db.
ENV DATABASE_URL=file:/tmp/lazybackup-build.db
RUN bun run build

# Complete trees for packages Next's file tracer under-includes (notably
# @libsql/* Bun export conditions + musl natives). Strip UI/bundled deps so
# this overlay stays ~45MB instead of a full ~560MB node_modules.
FROM base AS prod-dependencies
WORKDIR /app
COPY package.json bun.lock* ./
RUN bun install --frozen-lockfile --production \
 && rm -rf \
      node_modules/next \
      node_modules/@next \
      node_modules/react \
      node_modules/react-dom \
      node_modules/scheduler \
      node_modules/lucide-react \
      node_modules/date-fns \
      node_modules/dayjs \
      node_modules/@img \
      node_modules/@radix-ui \
      node_modules/@tanstack \
      node_modules/@hookform \
      node_modules/react-hook-form \
      node_modules/sonner \
      node_modules/next-themes \
      node_modules/class-variance-authority \
      node_modules/clsx \
      node_modules/tailwind-merge \
      node_modules/tailwindcss-animate \
      node_modules/tailwindcss \
      node_modules/drizzle-orm \
      node_modules/@aws-sdk \
      node_modules/@smithy \
      node_modules/@aws-crypto \
      node_modules/@aws \
      node_modules/@modelcontextprotocol \
      node_modules/mcp-handler \
      node_modules/zod \
      node_modules/nanoid \
      node_modules/@types \
      node_modules/caniuse-lite \
      node_modules/styled-jsx \
      node_modules/sharp \
      node_modules/@swc \
      node_modules/postcss \
      node_modules/@floating-ui \
      node_modules/csstype \
      node_modules/typescript

FROM oven/bun:1.4.5-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
# Next.js standalone server.js listens on process.env.HOSTNAME, which Docker sets
# to the container hostname -> the app bound only its own container IP and the
# loopback healthcheck below could never connect. Bind all interfaces.
ENV HOSTNAME=0.0.0.0

# rsync/scp on the app host; sqlite3 gives database dumps a consistent
# `.backup` snapshot (without it, SQLite falls back to copying a live file);
# curl for compose healthcheck; docker-cli talks to an optional mounted
# /var/run/docker.sock (no daemon or plugins; the socket is not mounted)
RUN apk add --no-cache openssh-client rsync curl git sqlite docker-cli

COPY --from=builder /app/.next/standalone ./
COPY --from=builder /app/.next/static ./.next/static
COPY --from=builder /app/public ./public
# Lost app password: docker exec -it lazybackup bun reset-password.js
COPY scripts/reset-password.js ./reset-password.js
# Overlay completes under-traced native/DB packages without replacing
# the slim Next standalone tree.
COPY --from=prod-dependencies /app/node_modules ./node_modules

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=10s --start-period=10m --retries=3 \
  CMD curl -fsS http://127.0.0.1:3000/api/health || exit 1

CMD ["bun", "server.js"]
