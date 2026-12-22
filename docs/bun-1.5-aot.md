# Bun 1.5 AOT evaluation (LazyBackup server: parked)

**Status (2026-12-22):**

- **LazyBro: adopted.** Its binaries and the desktop app's agent compile with
  Bun 1.5.0 AOT + `--trim` since
  [#112](https://github.com/Ceneka/lazybackup/pull/112); see
  [LazyBro: what was adopted](#lazybro-what-was-adopted).
- **LazyBackup server: parked.** It stays on Bun 1.4.5 JIT. Bun still marks the
  AOT compiler as experimental and the Next.js build gets larger, not smaller.
  Re-check when either changes.

The server was evaluated on 2026-12-21 with Bun 1.5.0 on the
`feat/dedup-streaming` tree at `52a1c5b`.

This is an internal engineering note, not an install guide. The user-facing
docs stay in [`docs/README.md`](./README.md).

## TL;DR

- **LazyBro (`bro/`): clear win, adopted.** The Linux x64 binary drops from
  105 MiB (Bun 1.4 JIT) to 57 MiB, cold start from ~95 ms to ~16 ms and idle
  RSS drops slightly.
- **LazyBackup (Next.js standalone): works, but not worth adopting yet.** The
  server compiles and runs, starts faster and uses less RSS, but the image is
  ~26 MB larger than the Bun 1.5 JIT image (+71 MB vs the Bun 1.4.5 image),
  `--trim` removes almost nothing, and it needs extra entry points
  (`styled-jsx`) beyond Bun's documented command. The standalone-executable
  bug in `resolveBunBinary` was fixed in the same PR that added this note.
- **Bun 1.5 runtime itself:** the full `bun test --isolate` suite and the full
  `lb-test-suite` pass on Bun 1.5. The Alpine base image grew from 115.5 MB to
  159.7 MB (+44 MB), which is why a plain Bun bump enlarges every image.

## What changes with Bun 1.5 AOT

- `bun compile` is shorthand for `bun build --compile --aot`. `bun build
  --compile` **still bundles for the JIT** in 1.5 unless `--aot` is passed, so
  an unchanged build script gets a larger JIT binary, not an AOT one.
- AOT type-checks the program before compiling and exits non-zero on type
  errors. `--trim` removes Bun/Node APIs the program never calls; `--explain`
  lists slow paths / what blocks trim; `--aot-order` records a startup profile;
  `--no-compile-runtime` emits only the compiled program (run with
  `bun --aot-program-file`).
- **No cross-compilation:** `bun compile --target=...` refuses another platform
  unless `--no-aot` is passed, so every OS/arch needs a native build.
- AOT executables do not read `.env` or `bunfig.toml` by default, force
  `process.env.NODE_ENV` to `production` at build time, treat built-in
  prototypes as read-only, interpret `eval`/`new Function` without JIT, and
  only contain files that were imported/required or embedded with `--asset`.
- LazyBro compiles with no warnings. In Alpine the compiled executable needs
  `libstdc++` and `libgcc` at runtime; a bare `alpine` image fails to start
  without them.
- LazyBackup's Next.js standalone server needs more than Bun's documented
  Next.js recipe (`bun compile ./server.js ".next/server/**/*.js" --asset
  .next --asset public`): Next's `require-hook` resolves `styled-jsx` at
  runtime, so `node_modules/styled-jsx/package.json` and
  `node_modules/styled-jsx/style.js` must also be entry points. After that it
  boots, serves pages/static assets and auth setup (argon2/libsql) works.
  `--trim` is blocked by `eval`/`new Function` in Next and the `sharp` native
  addon, so the binary stays ~330 MB.

## Functional compatibility found

### LazyBackup Next.js AOT

- `resolveBunBinary()` (`src/lib/database/index.ts`) returned
  `process.execPath` whenever `process.versions.bun` was set. Inside a compiled
  executable `process.execPath` is the server binary, not the Bun CLI, so
  SQLite snapshots ran `server-aot -e <script>`: that starts a second Next
  server and fails with `EADDRINUSE 0.0.0.0:3000`. This breaks
  `lazybackup_instance` backups (and makes the local SQLite fallback warn
  instead of chasing the snapshot). The fix in this PR makes the running Bun
  executable resolution return `null` for standalone executables, so the code
  falls back to `BUN_BINARY`, `bun` on `PATH`, `~/.bun/bin/bun` or the typed
  "no Bun runtime" path (WAL-safe instance copy / `sqlite3` CLI where
  present).
- The Docker image ships `sqlite3`, so local SQLite database backups still use
  the CLI; only the Bun `VACUUM INTO` path needs a real `bun` binary.
- Everything else covered by the targeted AOT e2e run passed: smoke/auth/login
  + static assets, local path backups, local SQLite, sessions, local dedup and
  the LazyBro AOT client. The two failures were both the instance-backup tests
  hitting the `EADDRINUSE` above.

### Bun 1.5 breaking changes checked against this repo

- `Bun.serve()` defaults to production and `bun build` defaults to production:
  LazyBro's server and UI build are unaffected (they never relied on dev
  defaults).
- `bun test` async assertions now need `await`, and `vi`/`jest` mocks hoist:
  the repo still passes `bun test --isolate` (see below).
- `bun check` (TypeScript 7.1) runs in ~60 ms on 647 files but reports 3 errors
  that `tsc --noEmit` does not: two side-effect CSS imports (`TS2882`) and one
  `Uint8Array<ArrayBufferLike>` vs `BufferSource` check in
  `src/lib/auth/session.ts`. Not a blocker for AOT (`bun compile` type-checks
  with the same checker, so source entry points need those fixed first if the
  app is later compiled from TypeScript).
- Rebuilding `bro/src/ui/index.html` with `bun run build:ui` under Bun 1.5
  changes the minified bundle slightly; regenerate and commit it as part of any
  Bun upgrade.

## Benchmarks

Host: 4 vCPU Linux container, Docker 27, Bun 1.5.0 (unless noted), images built
locally from the same source. Medians; startup numbers include the noise of a
shared CI/dev host—treat them as relative, not laboratory absolute values.

### LazyBro binaries (15 starts each)

| Variant | Size | Startup (median) | Idle RSS | RSS after 400 req |
|---|---:|---:|---:|---:|
| Bun 1.4.4 source/JIT | 102.3 MiB | 221 ms | 50.9 MB | 54.1 MB |
| Bun 1.5.0 source/JIT | 151.8 MiB | 119 ms | 47.6 MB | 51.5 MB |
| Bun 1.4.4 `bun build --compile` | 105.2 MiB | 95 ms | 38.3 MB | 44.4 MB |
| Bun 1.5 `compile --no-aot` | 154.8 MiB | 71 ms | 37.9 MB | 43.2 MB |
| Bun 1.5 AOT (`bun compile`) | 75.7 MiB | 53 ms | 35.0 MB | 39.0 MB |
| **Bun 1.5 AOT `--trim`** | **57.3 MiB** | **16 ms** | **34.2 MB** | **38.0 MB** |

### Docker images

| Image | Size |
|---|---:|
| `lbt-lazybro:dev` (Bun 1.4.5, runtime `bun run src/main.ts`) | 125.1 MB |
| LazyBro source on Bun 1.5 | 169.3 MB (+35%) |
| LazyBro AOT without trim | 84.8 MB |
| **LazyBro AOT `--trim` trial image** (Alpine + `libstdc++`/`libgcc`) | **68.8 MB (−45% vs 1.4.5, −59% vs 1.5 source)** |
| LazyBackup runner base, Bun 1.4.5 (current) | 291.7 MB |
| LazyBackup runner base, Bun 1.5 JIT | 336.1 MB (+44.4 MB) |
| LazyBackup AOT runner base (330.6 MB binary + Alpine/tools) | 362.6 MB (+70.9 vs 1.4.5, +26.5 vs 1.5 JIT) |
| e2e LazyBackup image with Docker/DB clients, 1.5 JIT / AOT | 422.0 MB / 446.0 MB |

`oven/bun:1.4.5-alpine` is 115.5 MB and `oven/bun:1.5.0-alpine` is 159.7 MB
(+44 MB). The LazyBackup AOT binary took ~39–41 s to build in Alpine
(2,449 modules, 554,830 lines type-checked).

### LazyBackup server (container start → `/api/health`, 9 runs)

| Variant | Median start | Idle RSS | RSS after 500 health req |
|---|---:|---:|---:|
| Bun 1.4.5 JIT | 1.56 s | 220.6 MB | 233.2 MB |
| Bun 1.5 JIT | 1.63 s | 219.0 MB | 301.2 MB |
| Bun 1.5 AOT (compiled server) | **1.12 s** | **203.6 MB** | **215.1 MB** |

Next's own `Ready in` log went from ~142–159 ms (JIT) to ~33–104 ms (AOT).
Request throughput for 500 sequential health requests was in the same noisy
0.74–1.01 s band for all three; no conclusion there.

## Tests and e2e

- Unit tests with Bun 1.5: LazyBackup `bun test --isolate` **3340 pass, 2 skip,
  0 fail**; LazyBro `bun test` **525 pass, 0 fail**; `tsc --noEmit` passes.
- Full `lb-test-suite` with the **Bun 1.5 JIT LazyBackup image + Bun 1.5 AOT
  `--trim` LazyBro image**: **184 pass, 1 skip, 0 fail** (185 tests, 76 files,
  ~18 min). So Bun 1.5 as the app runtime and the AOT LazyBro client both pass
  the complete e2e suite.
- Targeted `lb-test-suite` with the **Bun 1.5 AOT LazyBackup server** on seven
  files (smoke, local path, SQLite, instance, auth/session, local dedup,
  LazyBro): **22 pass, 2 fail**; both failures were `52 instance meta-backup`
  hitting the `resolveBunBinary`/`EADDRINUSE` bug described above. Run these
  again after revisiting AOT and after merging this fix; a full AOT e2e was not
  run because the known failure was already reproduced.

## LazyBro: what was adopted

Merged after 0.9.1, not in a release yet. Released 0.9.1 binaries (Bun 1.4.5 JIT)
against the #112 CI builds:

| Target | JIT | AOT + trim |
|---|---:|---:|
| Linux x64 | 105.3 MiB | 57.3 MiB |
| Linux arm64 | 105.4 MiB | 56.6 MiB |
| macOS arm64 | 86.2 MiB | 47.9 MiB |
| macOS x64 | 94.8 MiB | 51.3 MiB |
| Windows x64 | 111.2 MiB | 76.7 MiB |

- System requirements did not change: glibc 2.17 and macOS 13. The Linux x64
  binary, compiled on an AVX2 host, also runs on an emulated Nehalem CPU (no AVX).
- `lazybro-binaries.yml` builds each target on its own runner, and
  `bro/scripts/smoke-binary.ts` runs every binary (UI, API, SQLite, age, backup
  and restore, quit), including the agent extracted from each desktop installer.
- **Packaging trap:** `strip` fails on an AOT ELF binary and `patchelf` corrupts
  it without an error (it then fails with `ENOEXEC`). `linuxdeploy` runs both for
  the AppImage, so `bro/desktop/scripts/linuxdeploy-patchelf.sh` and `NO_STRIP=1`
  leave the agent untouched. Expect the same from any tool that rewrites ELF files.
- The binaries no longer read a `.env` file from the working directory.
- LazyBro has no published Docker image; the image sizes above come from the e2e
  suite's test images.

## Checklist for revisiting AOT on the LazyBackup server

1. Confirm `bun compile` is no longer experimental and check release notes for
   Next.js and `--trim` improvements.
2. Re-run the full e2e suite against an AOT LazyBackup image; every test must pass.
3. Re-measure image size and build time. Adopt only if the image gets smaller than
   the JIT one.
4. Build amd64 and arm64 images natively (AOT cannot cross-compile).
5. Re-check the `docker-alpine` CI job and `bun test --isolate` on musl with the
   newer Bun.
6. Keep the `resolveBunBinary` standalone guard: `Bun.isStandaloneExecutable`
   identifies an executable whose `process.execPath` cannot run `bun -e`.

## Reproduction notes

Everything was run out-of-tree (`/tmp`), with the system Bun 1.4.4 untouched:

```sh
# LazyBro AOT binary (host Linux x64)
cd bro
bun compile --trim src/main.ts --outfile /tmp/lazybro-aot

# LazyBackup Next.js AOT (inside oven/bun:1.5.0-alpine, from .next/standalone)
bun compile ./server.js ".next/server/**/*.js" \
  node_modules/styled-jsx/package.json node_modules/styled-jsx/style.js \
  --asset .next --asset public --outfile /tmp/server-aot

# e2e against prebuilt images
LBT_PROJECT=lbt-aot LBT_IMAGE=lbt-lazybackup:aot-e2e \
  LBT_LAZYBRO_IMAGE=lbt-lazybro:aot-e2e \
  LBT_PLAYWRIGHT_IMAGE=lbt-playwright:dev \
  ../lb-test-suite/bin/lbt all tests/00-smoke.test.ts ...
```
