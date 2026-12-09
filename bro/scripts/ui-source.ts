// Shared by scripts/build-ui.ts and src/ui.test.ts. The committed
// src/ui/index.html records a hash of everything that goes into it, so a test
// fails when the UI sources changed and the build was not re-run.

import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

const BRO_DIR = path.resolve(import.meta.dir, '..');

export const UI_SOURCE_DIR = path.join(BRO_DIR, 'ui');
export const UI_OUTPUT_FILE = path.join(BRO_DIR, 'src', 'ui', 'index.html');
export const UI_HASH_MARKER = 'lazybro-ui-source-sha256:';

/** Build inputs outside ui/ that still change the generated page. */
const EXTRA_INPUTS = ['scripts/build-ui.ts', 'scripts/ui-source.ts'];

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) {
      out.push(...walk(full));
    } else {
      out.push(full);
    }
  }
  return out;
}

/** Sorted, repo-relative (posix) paths of every file the built page depends on. */
export function uiSourceFiles(): string[] {
  const files = walk(UI_SOURCE_DIR)
    // Tests never reach the page, so editing them must not mark it stale.
    .filter((file) => !/\.test\.tsx?$/.test(file));
  for (const extra of EXTRA_INPUTS) files.push(path.join(BRO_DIR, extra));
  return files
    .map((file) => path.relative(BRO_DIR, file).split(path.sep).join('/'))
    .sort();
}

export function uiSourceHash(): string {
  const hash = createHash('sha256');
  for (const rel of uiSourceFiles()) {
    hash.update(rel);
    hash.update('\0');
    hash.update(readFileSync(path.join(BRO_DIR, rel)));
    hash.update('\0');
  }
  return hash.digest('hex');
}

export function hashMarkerComment(hash: string): string {
  return `<!-- ${UI_HASH_MARKER} ${hash} -->`;
}

/** The hash recorded in a built page, or null when it has none. */
export function embeddedUiHash(html: string): string | null {
  const match = new RegExp(`${UI_HASH_MARKER} ([0-9a-f]{64})`).exec(html);
  return match ? match[1] : null;
}
