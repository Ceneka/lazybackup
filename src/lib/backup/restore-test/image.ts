/**
 * Restore-test database image selection.
 *
 * The test loads a dump into a throwaway container using the same engine
 * version as the source so extension/version-specific SQL parses the way a
 * real restore would. An explicit per-backup `restoreTestImage` always wins.
 */

export const RESTORE_TEST_IMAGE_MAX_LENGTH = 512;

const IMAGE_COMPONENT = '[a-z0-9]+(?:[._-][a-z0-9]+)*';
const IMAGE_TAG = '[A-Za-z0-9_][A-Za-z0-9._-]{0,127}';
const IMAGE_DIGEST = 'sha256:[a-fA-F0-9]{64}';
const IMAGE_RE = new RegExp(
  `^(?:[a-zA-Z0-9][a-zA-Z0-9.-]*(?::[0-9]{1,5})?/)?${IMAGE_COMPONENT}(?:/${IMAGE_COMPONENT})*(?::${IMAGE_TAG})?(?:@${IMAGE_DIGEST})?$`
);

/**
 * Accept a Docker image reference (name, optional tag, optional digest,
 * optional registry/port). Rejects whitespace, shell metacharacters, leading
 * options (`-…`) and traversal segments so it is safe in argv and remote shell
 * commands alike.
 */
export function isValidRestoreTestImage(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > RESTORE_TEST_IMAGE_MAX_LENGTH) return false;
  if (trimmed.startsWith('-')) return false;
  return IMAGE_RE.test(trimmed);
}

export type RestoreTestDumpEngine = 'postgres' | 'mysql' | 'mariadb';

export type RestoreTestDetectedDump = {
  engine: RestoreTestDumpEngine;
  /** Default Docker image for this engine/version (e.g. `postgres:16`). */
  image: string;
  major: number;
  minor: number | null;
};

/**
 * Detect the engine family and major version from the plain SQL dump header.
 * PostgreSQL: `-- Dumped from database version 16.4`;
 * MySQL/MariaDB: `-- Server version 8.0.36` / `10.11.6-MariaDB…`.
 */
export function detectDumpImage(
  text: string,
  fallbackEngine?: string | null
): RestoreTestDetectedDump | null {
  const pg = text.match(
    /^--\s*Dumped from database version\s+(\d+)(?:\.(\d+))?/im
  );
  if (pg) {
    const major = Number(pg[1]);
    if (Number.isInteger(major) && major > 0) {
      return {
        engine: 'postgres',
        image: `postgres:${major}`,
        major,
        minor: pg[2] ? Number(pg[2]) : null,
      };
    }
  }

  const server = text.match(/^--\s*Server version\s+([^\r\n]+)/im);
  if (server) {
    const version = server[1]!.trim();
    const numbers = version.match(/^(\d+)\.(\d+)/);
    if (numbers) {
      const major = Number(numbers[1]);
      const minor = Number(numbers[2]);
      const isMariaDb =
        /mariadb/i.test(version) ||
        fallbackEngine === 'mariadb' ||
        (!fallbackEngine && /mariadb/i.test(version));
      const engine: RestoreTestDumpEngine = isMariaDb ? 'mariadb' : 'mysql';
      return {
        engine,
        image: `${engine}:${major}.${minor}`,
        major,
        minor,
      };
    }
  }

  // Some minimal dumps only carry the pg_dump command line marker
  // (`-- Dumped from database version` is standard; accept `-- PostgreSQL
  // database dump` without a version only when the config names the engine).
  if (fallbackEngine === 'postgres' && /^--\s*PostgreSQL database dump/im.test(text)) {
    return { engine: 'postgres', image: 'postgres:latest', major: 0, minor: null };
  }
  return null;
}
