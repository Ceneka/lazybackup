import { z } from 'zod';
import { backupConfigSchema } from './schema';

/**
 * JSON Schema for the create_backup / update_backup body, generated from the
 * same Zod schema the API parses. `io: 'input'` keeps preprocess fields as
 * their real input types (integer/string/null) instead of transform output.
 */
export function backupConfigJsonSchema(): Record<string, unknown> {
  return z.toJSONSchema(backupConfigSchema, {
    io: 'input',
    unrepresentable: 'any',
  }) as Record<string, unknown>;
}
