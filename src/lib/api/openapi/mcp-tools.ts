import type { McpServer } from '@modelcontextprotocol/server'
import { registerLazyBackupTools } from '@/lib/mcp/register'

export type McpToolAccess = 'read' | 'write' | 'remote_exec'

export type McpToolInfo = {
  name: string
  title?: string
  description: string
  access: McpToolAccess
}

type RegisteredTool = { name: string; title?: string; description: string }

function collectRegistered(options: {
  canWrite: boolean
  canRemoteExec: boolean
}): Map<string, RegisteredTool> {
  const tools = new Map<string, RegisteredTool>()
  const server = {
    registerTool: (
      name: string,
      config?: { title?: string; description?: string }
    ) => {
      tools.set(name, {
        name,
        title: config?.title,
        description: config?.description ?? '',
      })
    },
    registerResource: () => {},
  }
  registerLazyBackupTools(server as unknown as McpServer, {
    canWrite: options.canWrite,
    canRemoteExec: options.canRemoteExec,
  })
  return tools
}

/**
 * Collect the MCP tools and their metadata by calling `registerLazyBackupTools`
 * with a fake server (same pattern as src/lib/mcp/register.test.ts). The access
 * level comes from which registration gates expose the tool: always = read,
 * `canWrite` = write, only `canRemoteExec` = remote_exec.
 */
export function collectMcpTools(): McpToolInfo[] {
  const read = collectRegistered({ canWrite: false, canRemoteExec: false })
  const write = collectRegistered({ canWrite: true, canRemoteExec: false })
  const remote = collectRegistered({ canWrite: true, canRemoteExec: true })
  const all = new Map<string, RegisteredTool>()
  for (const source of [read, write, remote]) {
    for (const [name, info] of source) {
      if (!all.has(name)) all.set(name, info)
    }
  }
  const tools: McpToolInfo[] = []
  for (const [name, info] of all) {
    const access: McpToolAccess = read.has(name)
      ? 'read'
      : write.has(name)
        ? 'write'
        : 'remote_exec'
    tools.push({
      name,
      title: info.title,
      description: info.description,
      access,
    })
  }
  return tools.sort((a, b) => a.name.localeCompare(b.name))
}
