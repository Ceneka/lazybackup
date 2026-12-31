#!/usr/bin/env bun
/**
 * Lost the LazyBackup app password? Run this inside the container:
 *
 *   docker exec -it lazybackup bun reset-password.js
 *   docker exec -it lazybackup bun reset-password.js --yes --passkeys
 *
 * Removes the app password, optionally all passkeys, and invalidates every
 * signed-in browser session. It only writes to SQLite (WAL, 5 s busy timeout),
 * so it is safe while the app runs: middleware and API routes read the app
 * password, passkeys, session secret and session epoch from SQLite on every
 * request, with no in-memory auth cache to restart.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

const USAGE = `Usage: bun reset-password.js [options]

Removes the LazyBackup app password and signs out all browser sessions.
The running app picks this up immediately; no restart is needed.

Options:
  --passkeys   Also remove all registered passkeys
  --yes, -y    Do not ask for confirmation
  --help, -h   Show this help

The database is chosen with DATABASE_URL (default: file:./data.db).
After running, the web UI is open to anyone who can reach it until you set a
new password under Settings → Sign-in & access.`;

function parseArgs(argv) {
  const options = { passkeys: false, yes: false, help: false };
  for (const arg of argv) {
    if (arg === '--passkeys') options.passkeys = true;
    else if (arg === '--yes' || arg === '-y') options.yes = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else {
      console.error(`Unknown option: ${arg}\n`);
      console.error(USAGE);
      process.exit(2);
    }
  }
  return options;
}

function resolveDbPath(rawUrl = process.env.DATABASE_URL || 'file:./data.db') {
  const raw = rawUrl.trim();
  if (/^(?:libsql|https?|wss?):\/\//i.test(raw)) {
    throw new Error(
      'DATABASE_URL points to a remote libsql/http database; reset-password.js only works with a local SQLite file.'
    );
  }
  if (raw.startsWith('file:')) {
    let filePath = raw.slice('file:'.length);
    const suffix = filePath.search(/[?#]/);
    if (suffix >= 0) filePath = filePath.slice(0, suffix);
    if (filePath.startsWith('///')) return filePath.slice(2);
    if (filePath.startsWith('//')) {
      const slash = filePath.indexOf('/', 2);
      return slash >= 0 ? filePath.slice(slash) : filePath;
    }
    return path.resolve(filePath);
  }
  return path.resolve(raw);
}

function askConfirmation(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer);
    });
  });
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(USAGE);
    return;
  }

  let dbPath;
  try {
    dbPath = resolveDbPath();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
  if (!fs.existsSync(dbPath)) {
    console.error(`LazyBackup database not found: ${dbPath}`);
    console.error('Set DATABASE_URL to the SQLite file, e.g. file:/app/data/data.db');
    process.exit(1);
  }

  if (!options.yes) {
    console.log('This will:');
    console.log('  - remove the LazyBackup app password');
    if (options.passkeys) console.log('  - remove all registered passkeys');
    console.log('  - sign out every browser session (all session cookies stop working)');
    console.log(`Database: ${dbPath}`);
    if (options.passkeys) {
      console.log('Any user who can reach LazyBackup will have full access until a new password or passkey is set.');
    } else {
      console.log('Passkeys (if any) stay in place. If there are none, anyone who can reach LazyBackup will have full access until a new password is set.');
    }
    const answer = await askConfirmation('\nType "yes" to continue: ');
    if (answer.trim().toLowerCase() !== 'yes') {
      console.log('Cancelled. Nothing changed.');
      process.exitCode = 1;
      return;
    }
  }

  const { Database } = require('bun:sqlite');
  let db;
  try {
    db = new Database(dbPath);
    db.exec('PRAGMA busy_timeout = 5000');
  } catch (error) {
    console.error(
      `Could not open ${dbPath}: ${error instanceof Error ? error.message : String(error)}`
    );
    process.exit(1);
  }

  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      const passwordChanges = db
        .query("DELETE FROM settings WHERE key = 'appPasswordHash'")
        .run().changes;
      let passkeysRemoved = 0;
      if (options.passkeys) {
        passkeysRemoved = db.query('DELETE FROM webauthn_credentials').run().changes;
      }
      const epoch = Number(
        db.query("SELECT value FROM settings WHERE key = 'sessionEpoch'").get()?.value ?? 0
      );
      const nextEpoch = (Number.isFinite(epoch) ? epoch : 0) + 1;
      db.query(
        `INSERT INTO settings (id, key, value, created_at, updated_at)
         VALUES (?, 'sessionEpoch', ?, unixepoch(), unixepoch())
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = unixepoch()`
      ).run(crypto.randomUUID(), String(nextEpoch));
      const passkeysLeft = Number(
        db.query('SELECT COUNT(*) AS count FROM webauthn_credentials').get()?.count ?? 0
      );
      db.exec('COMMIT');

      if (passwordChanges === 0) {
        console.log('No app password was configured.');
      } else {
        console.log('App password removed.');
      }
      if (options.passkeys) {
        console.log(
          passkeysRemoved === 0
            ? 'No passkeys were configured.'
            : `Removed ${passkeysRemoved} passkey${passkeysRemoved === 1 ? '' : 's'}.`
        );
      }
      console.log(`All browser sessions are signed out (session epoch ${nextEpoch}).`);

      if (passkeysLeft > 0) {
        console.log(
          `\n${passkeysLeft} passkey${passkeysLeft === 1 ? ' still protects' : 's still protect'} this instance. Sign in with a passkey.`
        );
      } else {
        console.log(
          '\nWARNING: The instance is OPEN. Anyone who can reach it has full access until you set a new password in Settings -> Sign-in & access.'
        );
      }
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // The transaction may already be closed.
      }
      throw error;
    }
  } catch (error) {
    console.error(
      `Failed to reset the password: ${error instanceof Error ? error.message : String(error)}`
    );
    process.exit(1);
  } finally {
    try {
      db.close();
    } catch {
      // ignore close errors
    }
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
