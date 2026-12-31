import { z } from 'zod';
import { databaseConnectionTestSchema } from './schema';

/**
 * Body for POST /api/backups/database/list: the same connection fields and
 * rules as `database/test`, without requiring a database name (the probe
 * connects to maintenance storage). SQLite has no database list.
 */
export const databaseListProbeSchema = z
  .preprocess((raw) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
    const data = raw as Record<string, unknown>;
    if (data.dbEngine === 'sqlite') {
      return { ...data, sourcePath: '/tmp/.sqlite-placeholder' };
    }
    // The probe never uses the target database name; give the shared schema a
    // valid placeholder so a missing name is not reported as an error.
    return {
      ...data,
      sourcePath: data.dbEngine === 'postgres' ? 'postgres' : 'app',
    };
  }, databaseConnectionTestSchema)
  .superRefine((data, ctx) => {
    if (data.dbEngine === 'sqlite') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'SQLite has no database list — enter the file path',
        path: ['dbEngine'],
      });
    }
  });
