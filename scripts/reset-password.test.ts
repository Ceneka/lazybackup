import { Database } from 'bun:sqlite'
import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const script = path.join(import.meta.dir, 'reset-password.js')

function createTestDb() {
  const dir = mkdtempSync(path.join(tmpdir(), 'lba-reset-password-'))
  const dbPath = path.join(dir, 'data.db')
  const db = new Database(dbPath)
  db.exec('PRAGMA journal_mode = WAL')
  db.exec(`
    CREATE TABLE settings (
      id text PRIMARY KEY NOT NULL,
      key text NOT NULL UNIQUE,
      value text,
      created_at integer NOT NULL DEFAULT (unixepoch()),
      updated_at integer NOT NULL DEFAULT (unixepoch())
    );
    CREATE TABLE webauthn_credentials (
      id text PRIMARY KEY NOT NULL,
      credential_id text NOT NULL UNIQUE
    );
  `)
  db.query(
    "INSERT INTO settings (id, key, value) VALUES (?, 'appPasswordHash', 'hash')"
  ).run(crypto.randomUUID())
  db.query(
    "INSERT INTO settings (id, key, value) VALUES (?, 'authSetupCompleted', 'true')"
  ).run(crypto.randomUUID())
  db.query(
    "INSERT INTO settings (id, key, value) VALUES (?, 'sessionEpoch', '4')"
  ).run(crypto.randomUUID())
  db.query(
    "INSERT INTO webauthn_credentials (id, credential_id) VALUES ('p1', 'cred-1')"
  ).run()
  return { dir, dbPath, db }
}

function run(dbPath: string, args: string[], input?: string) {
  return spawnSync(process.execPath, [script, ...args], {
    encoding: 'utf8',
    input,
    env: { ...process.env, DATABASE_URL: `file:${dbPath}` },
  })
}

function setting(db: Database, key: string): string | null {
  const row = db.query('SELECT value FROM settings WHERE key = ?').get(key) as
    | { value: string | null }
    | null
  return row?.value ?? null
}

function passkeys(db: Database): number {
  return (
    db.query('SELECT COUNT(*) AS count FROM webauthn_credentials').get() as {
      count: number
    }
  ).count
}

function epoch(db: Database): number {
  return Number(setting(db, 'sessionEpoch'))
}

describe('reset-password.js', () => {
  test('removes the password, keeps passkeys and bumps the session epoch', () => {
    const { dir, dbPath, db } = createTestDb()
    try {
      const result = run(dbPath, ['--yes'])
      expect(result.status).toBe(0)
      expect(result.stdout).toContain('App password removed.')
      expect(result.stdout).toContain('passkey still protects')
      expect(result.stdout).not.toContain('instance is OPEN')
      expect(setting(db, 'appPasswordHash')).toBeNull()
      expect(setting(db, 'authSetupCompleted')).toBe('true')
      expect(passkeys(db)).toBe(1)
      expect(epoch(db)).toBe(5)
    } finally {
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('--passkeys removes passkeys too', () => {
    const { dir, dbPath, db } = createTestDb()
    try {
      const result = run(dbPath, ['--yes', '--passkeys'])
      expect(result.status).toBe(0)
      expect(result.stdout).toContain('Removed 1 passkey.')
      expect(result.stdout).toContain('instance is OPEN')
      expect(setting(db, 'appPasswordHash')).toBeNull()
      expect(passkeys(db)).toBe(0)
      expect(epoch(db)).toBe(5)
    } finally {
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('asks for confirmation unless --yes is given', () => {
    const { dir, dbPath, db } = createTestDb()
    try {
      const declined = run(dbPath, [], 'no\n')
      expect(declined.status).toBe(1)
      expect(declined.stdout).toContain('Cancelled')
      expect(setting(db, 'appPasswordHash')).toBe('hash')
      expect(epoch(db)).toBe(4)

      const accepted = run(dbPath, [], 'yes\n')
      expect(accepted.status).toBe(0)
      expect(setting(db, 'appPasswordHash')).toBeNull()
      expect(epoch(db)).toBe(5)
    } finally {
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('reports a missing database and unknown options', () => {
    const missing = path.join(tmpdir(), `lba-missing-${Date.now()}/data.db`)
    const missingResult = run(missing, ['--yes'])
    expect(missingResult.status).toBe(1)
    expect(missingResult.stderr).toContain('LazyBackup database not found')

    const { dir, dbPath, db } = createTestDb()
    try {
      const unknown = run(dbPath, ['--bogus'])
      expect(unknown.status).toBe(2)
      expect(unknown.stderr).toContain('Unknown option')
    } finally {
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
