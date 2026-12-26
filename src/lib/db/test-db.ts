import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import * as realDb from '@/lib/db';
import * as schema from './schema';

/** `mock` of `bun:test`, passed in because the app build has no types for it. */
type ModuleMocker = { module(name: string, factory: () => Record<string, unknown>): unknown };

/**
 * Tests only: point `@/lib/db` at a fresh, fully migrated database in a temp
 * folder. Call it at the top of a test file, before importing the code under
 * test, and `close()` it in `afterAll` (module mocks are process-wide).
 */
export async function useMigratedTestDb(mock: ModuleMocker) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-test-db-'));
  const url = `file:${path.join(root, 'data.db')}`;
  const previousUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = url;
  // Copied before mocking: Bun patches the imported namespace in place.
  const realExports = { ...realDb };
  const client = createClient({ url, timeout: 5000 });
  const db = drizzle(client, { schema });
  mock.module('@/lib/db', () => ({ db }));
  const { runMigration } = await import('./migrate');
  await runMigration();
  return {
    db,
    client,
    async close() {
      mock.module('@/lib/db', () => realExports);
      if (previousUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = previousUrl;
      client.close();
      await fs.rm(root, { recursive: true, force: true });
    },
  };
}
