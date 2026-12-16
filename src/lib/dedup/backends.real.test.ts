/**
 * Real-backend integration tests for native chunk dedup (real S3-compatible
 * server + real SSH server in Docker). Skipped unless `LB_REAL_BACKENDS=1`, so
 * CI / `bun test --isolate` never needs Docker or network access.
 *
 * Run from the repository root:
 *   LB_REAL_BACKENDS=1 bun test src/lib/dedup/backends.real.test.ts
 *
 * The same cases also run standalone (with a PASS/FAIL summary) via:
 *   bun run scripts/dedup-real-backends.ts
 */
import { afterAll, test } from 'bun:test';

const enabled = process.env.LB_REAL_BACKENDS === '1';

if (!enabled) {
  test.skip('real backends skipped without LB_REAL_BACKENDS=1', () => {});
} else {
  const { REAL_BACKEND_CASES, startRealBackends } = await import(
    '../../../scripts/dedup-real-backends'
  );
  const ctx = await startRealBackends();
  afterAll(async () => {
    await ctx.stop();
  });
  for (const entry of REAL_BACKEND_CASES) {
    test(
      entry.name,
      async () => {
        const detail = await entry.run(ctx);
        console.log(`  ${entry.name}: ${detail}`);
      },
      600_000
    );
  }
}
