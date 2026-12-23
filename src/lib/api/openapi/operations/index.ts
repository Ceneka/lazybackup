import type { ApiOperation } from '../types'
import { authOperations } from './auth'
import { backupOperations } from './backups'
import { connectionOperations } from './connections'
import { peerOperations } from './peers'
import { systemOperations } from './system'

/**
 * MCP tools that intentionally have no REST route (see the coverage test:
 * every registered tool must be referenced by an operation or listed here).
 */
export const MCP_ONLY_TOOLS: Record<string, string> = {
  find_server:
    'Fuzzy-matches configured SSH servers by name, host or id; the REST list (`GET /api/servers`) has no query search.',
  get_backup_schema:
    'Returns the backup config JSON shape/defaults for MCP callers; the REST schema lives in the OpenAPI document.',
}

/**
 * Every REST operation in the instance, grouped by area file. The order here
 * is the order used for the OpenAPI document and docs/api-reference.md.
 */
export const ALL_OPERATIONS: readonly ApiOperation[] = [
  ...authOperations,
  ...backupOperations,
  ...connectionOperations,
  ...systemOperations,
  ...peerOperations,
]
