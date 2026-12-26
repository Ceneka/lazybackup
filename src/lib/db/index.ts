import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import * as schema from './schema';
import { SQLITE_BUSY_TIMEOUT_MS } from './pragmas';
import { assertDatabaseNotBlocked } from '../startup/state';

assertDatabaseNotBlocked();

// Create a database client. `timeout` is libsql's busy timeout and is applied
// to every connection in its pool (busy_timeout is a per-connection PRAGMA).
const client = createClient({
  url: process.env.DATABASE_URL || 'file:./data.db',
  timeout: SQLITE_BUSY_TIMEOUT_MS,
});

// Create a drizzle instance
export const db = drizzle(client, { schema }); 
