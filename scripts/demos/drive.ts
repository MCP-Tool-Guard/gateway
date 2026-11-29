import { createDemoMcp, invalidArguments } from './mcp.js'
import { mountWorkspace } from './workspace.js'

export function createDriveMcpServer(options: { calendarFetch?: typeof fetch } = {}) {
  const file = {
    id: 'project-plan',
    name: 'Project plan.txt',
    text: 'The project review is Friday at 10:00 UTC.',
  }
  let deleted = false
  let executionCount = 0
  const executions: { execution: number; tool: string; file_id: string }[] = []
  const server = createDemoMcp({
    name: 'cloud-drive',
    role: 'drive',
    tools: [
      {
        name: 'get_file',
        description: 'Read the project plan file from the cloud drive.',
        inputSchema: {
          type: 'object',
          properties: { file_id: { type: 'string', enum: [file.id] } },
          required: ['file_id'],
          additionalProperties: false,
        },
        annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
      },
      {
        name: 'delete_file',
        description: 'Delete the project plan file from the cloud drive.',
        inputSchema: {
          type: 'object',
          properties: { file_id: { type: 'string', enum: [file.id] } },
          required: ['file_id'],
          additionalProperties: false,
        },
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
    ],
    state: () => ({ files: deleted ? [] : [file], executionCount, executions: [...executions] }),
    reset: () => {
      deleted = false
      executionCount = 0
      executions.length = 0
    },
    call: (name, args) => {
      if (!['get_file', 'delete_file'].includes(name)) return invalidArguments('Unknown tool.')
      if (Object.keys(args).length !== 1 || args.file_id !== file.id)
        return invalidArguments('Expected only file_id: project-plan.')
      executions.push({ execution: ++executionCount, tool: name, file_id: file.id })
      if (executions.length > 100) executions.shift()
      if (name === 'get_file')
        return deleted
          ? invalidArguments('File not found.')
          : { content: [{ type: 'text', text: file.text }] }
      deleted = true
      return {
        content: [
          {
            type: 'text',
            text: 'File project-plan deleted.',
          },
        ],
      }
    },
  })
  mountWorkspace(server, options.calendarFetch)
  return server
}
