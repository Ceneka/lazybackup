import { describe, expect, test } from 'bun:test'
import type { McpServer } from '@modelcontextprotocol/server'
import { registerLazyBackupTools } from './register'

function collectRegisteredToolNames(options: {
  canWrite?: boolean
  canRemoteExec?: boolean
}): string[] {
  const names: string[] = []
  const server = {
    registerTool: (name: string) => {
      names.push(name)
    },
    registerResource: () => {},
  }
  registerLazyBackupTools(server as unknown as McpServer, options)
  return names
}

const READ_TOOLS = [
  'find_server',
  'list_docker_volumes',
  'list_docker_containers',
  'get_container_db_hints',
  'test_server',
  'list_backups',
  'get_backup',
  'validate_backup',
  'preview_retention',
  'scan_stored_runs',
  'verify_backup',
  'get_verification',
  'list_history',
  'get_history',
  'list_restores',
  'get_restore',
  'list_verifications',
  'list_restore_tests',
  'get_history_stats',
  'get_storage',
  'get_backup_storage',
  'get_settings',
  'get_notification_channels',
  'get_backup_schema',
  'list_servers',
  'list_s3_profiles',
  'get_s3_profile',
  'test_s3_profile',
  'list_git_repos',
  'get_git_repo',
  'test_git_repo',
  'list_ssh_keys',
  'get_ssh_key',
  'get_ssh_key_install_command',
  'get_dashboard',
  'get_status',
] as const

const WRITE_TOOLS = [
  'import_stored_runs',
  'test_database',
  'list_databases',
  'list_backup_files',
  'create_backup',
  'create_backups',
  'update_backup',
  'delete_backup',
  'run_backup',
  'cancel_run',
  'toggle_backup',
  'test_restore',
  'repair_backup',
  'cancel_restore',
  'restore_history',
  'create_server',
  'update_server',
  'convert_server_to_key',
  'delete_server',
  'create_s3_profile',
  'update_s3_profile',
  'delete_s3_profile',
  'create_git_repo',
  'update_git_repo',
  'delete_git_repo',
  'generate_ssh_key',
  'delete_ssh_key',
  'delete_history',
  'resume_schedules',
  'run_maintenance',
  'cancel_verification',
] as const

describe('registerLazyBackupTools', () => {
  test('read_only omits mutating tools and exec_command', () => {
    const names = collectRegisteredToolNames({ canWrite: false, canRemoteExec: false })
    expect(names).toEqual([...READ_TOOLS])
    for (const tool of WRITE_TOOLS) {
      expect(names).not.toContain(tool)
    }
    expect(names).not.toContain('exec_command')
  })

  test('write without remote_exec advertises mutations but not shell', () => {
    const names = collectRegisteredToolNames({ canWrite: true, canRemoteExec: false })
    for (const tool of READ_TOOLS) {
      expect(names).toContain(tool)
    }
    for (const tool of WRITE_TOOLS) {
      expect(names).toContain(tool)
    }
    expect(names).not.toContain('exec_command')
  })

  test('session-like auth advertises write tools and exec_command', () => {
    const names = collectRegisteredToolNames({ canWrite: true, canRemoteExec: true })
    expect(names).toContain('exec_command')
    for (const tool of WRITE_TOOLS) {
      expect(names).toContain(tool)
    }
  })
})
