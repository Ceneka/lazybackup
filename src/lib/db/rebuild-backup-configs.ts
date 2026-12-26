import { sql, type SQL } from 'drizzle-orm';
import type { SqlRunner } from './pragmas';

const TABLE = 'backup_configs';
const TEMP_TABLE = 'backup_configs_new';

/** Run a callback in one write transaction: everything is applied or nothing. */
export type SqlTransaction = (fn: (run: SqlRunner) => Promise<void>) => Promise<void>;

async function columnNames(run: SqlRunner, table: string): Promise<string[]> {
  const info = await run(sql.raw(`PRAGMA table_info(${table})`));
  return info.rows.map((row) => String(row.name));
}

async function countRows(run: SqlRunner, table: string): Promise<number> {
  const result = await run(sql.raw(`SELECT COUNT(*) AS c FROM ${table}`));
  return Number(result.rows[0]?.c ?? 0);
}

/**
 * Foreign keys must be off while a referenced table is dropped (or SQLite
 * deletes every history row with it), and the PRAGMA is ignored inside a
 * transaction. `defer_foreign_keys` would not stop the cascade.
 */
async function withoutForeignKeys(run: SqlRunner, fn: () => Promise<void>): Promise<void> {
  await run(sql.raw('PRAGMA foreign_keys = OFF'));
  try {
    await fn();
  } finally {
    await run(sql.raw('PRAGMA foreign_keys = ON'));
  }
}

async function assertForeignKeysOff(run: SqlRunner): Promise<void> {
  const state = await run(sql.raw('PRAGMA foreign_keys'));
  if (Number(state.rows[0]?.foreign_keys) !== 0) {
    throw new Error('Refusing to rebuild backup_configs with foreign keys enabled');
  }
}

/**
 * Versions up to 0.10 rebuilt `backup_configs` statement by statement, so a
 * kill could leave `backup_configs_new` behind: next to the full original
 * (killed before the DROP), alone (killed between DROP and RENAME), or next to
 * an empty `backup_configs` that a later start created again. Must run before
 * anything creates `backup_configs`.
 */
export async function recoverInterruptedConfigRebuild(
  run: SqlRunner,
  transaction: SqlTransaction
): Promise<boolean> {
  const tables = await run(
    sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${TABLE}, ${TEMP_TABLE})`
  );
  const names = new Set(tables.rows.map((row) => String(row.name)));
  if (!names.has(TEMP_TABLE)) return false;

  await withoutForeignKeys(run, () =>
    transaction(async (tx) => {
      await assertForeignKeysOff(tx);
      if (!names.has(TABLE)) {
        await tx(sql.raw(`ALTER TABLE ${TEMP_TABLE} RENAME TO ${TABLE}`));
        return;
      }
      const leftover = await countRows(tx, TEMP_TABLE);
      if (leftover > 0 && (await countRows(tx, TABLE)) === 0) {
        await tx(sql.raw(`DROP TABLE ${TABLE}`));
        await tx(sql.raw(`ALTER TABLE ${TEMP_TABLE} RENAME TO ${TABLE}`));
        return;
      }
      if (leftover > 0) {
        // Normally a plain copy of rows that are still in the original. Keep
        // any row that exists only here.
        const target = new Set(await columnNames(tx, TABLE));
        const shared = (await columnNames(tx, TEMP_TABLE)).filter((name) => target.has(name));
        const list = shared.map((name) => `"${name}"`).join(', ');
        await tx(
          sql.raw(
            `INSERT INTO ${TABLE} (${list}) SELECT ${list} FROM ${TEMP_TABLE} WHERE id NOT IN (SELECT id FROM ${TABLE})`
          )
        );
      }
      await tx(sql.raw(`DROP TABLE ${TEMP_TABLE}`));
    })
  );
  console.log('Recovered backup configurations from an interrupted upgrade');
  return true;
}

/** Replace `backup_configs` with a new definition in one transaction. */
export async function rebuildBackupConfigs(
  run: SqlRunner,
  transaction: SqlTransaction,
  statements: { create: SQL; copy: SQL }
): Promise<void> {
  await withoutForeignKeys(run, () =>
    transaction(async (tx) => {
      await assertForeignKeysOff(tx);
      const before = await countRows(tx, TABLE);
      await tx(statements.create);
      await tx(statements.copy);
      if ((await countRows(tx, TEMP_TABLE)) !== before) {
        throw new Error('backup_configs rebuild did not copy every row');
      }
      await tx(sql.raw(`DROP TABLE ${TABLE}`));
      await tx(sql.raw(`ALTER TABLE ${TEMP_TABLE} RENAME TO ${TABLE}`));
    })
  );
}
