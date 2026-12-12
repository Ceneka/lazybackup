import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "./cut-release";

/**
 * Drift guard: the landing's version badges and "what's new" copy must describe
 * what is built. A release bumps CHANGELOG.md / bro/package.json; this fails
 * (and with it the pre-push hook) until landing/src/lib/release-highlights.ts
 * and the generated landing/src/lib/version.ts follow.
 *
 * The Docker test image excludes `landing/` (.dockerignore), so these checks
 * only run where the landing site is checked out (CI `test`, local).
 */

const read = (path: string) => readFileSync(join(REPO_ROOT, path), "utf8");
const HAS_LANDING = existsSync(join(REPO_ROOT, "landing/src"));

const latestReleased = (() => {
  const match = /^## \[(\d+\.\d+\.\d+)\]/m.exec(read("CHANGELOG.md"));
  if (!match) throw new Error("CHANGELOG.md has no released version section");
  return match[1]!;
})();
const broVersion = JSON.parse(read("bro/package.json")).version as string;

describe.if(HAS_LANDING)("landing release copy", () => {
  test("release-highlights.ts names the built versions", async () => {
    const { lazybackupHighlights, lazybroHighlights } = await import(
      "../landing/src/lib/release-highlights"
    );
    // Fails after `bun run release`: refresh the highlights for this release.
    expect(lazybackupHighlights.version).toBe(latestReleased);
    expect(lazybroHighlights.version).toBe(broVersion);
    for (const h of [lazybackupHighlights, lazybroHighlights]) {
      expect(h.label.trim()).not.toBe("");
      expect(h.items.length).toBeGreaterThan(0);
      expect(h.summary.trim()).not.toBe("");
    }
  });

  test("generated version.ts is in sync (run: cd landing && bun run sync-changelog)", () => {
    const text = read("landing/src/lib/version.ts");
    expect(text).toContain(`LATEST_VERSION = ${JSON.stringify(latestReleased)}`);
    expect(text).toContain(`LAZYBRO_VERSION = ${JSON.stringify(broVersion)}`);
  });

  test("release highlights link to a post that exists", async () => {
    const { lazybackupHighlights, lazybroHighlights } = await import(
      "../landing/src/lib/release-highlights"
    );
    const posts = read("landing/src/lib/blog/posts.ts");
    for (const h of [lazybackupHighlights, lazybroHighlights]) {
      if (!h.post) continue;
      const slug = /^\/blog\/([a-z0-9-]+)$/.exec(h.post)?.[1];
      expect(slug).toBeDefined();
      expect(posts).toContain(`slug: "${slug}"`);
    }
  });

  test("pages do not hardcode a release version", () => {
    const pages = [
      "landing/src/app/page.tsx",
      "landing/src/app/bro/page.tsx",
      "landing/src/app/bro/download/page.tsx",
      "landing/src/app/features/page.tsx",
      "landing/src/components/landing/feature-bento.tsx",
    ];
    // Any literal semver (e.g. "0.5.0: recovery kits"); IPs have four parts.
    const stale = /(?<![\d.])\d+\.\d+\.\d+(?![\d.])/;
    for (const page of pages) {
      const hit = read(page)
        .split("\n")
        .find((line) => stale.test(line));
      // Use LATEST_VERSION / LAZYBRO_VERSION and release-highlights.ts instead.
      expect({ page, hit }).toEqual({ page, hit: undefined });
    }
  });
});
