import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { claudeFile } from './activity.mjs'
import { isClaudePermission } from './tool-permission.mjs'

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/
const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK

// Follow only the active tool call's parents. A later user turn, even in the
// same Claude process, must never inherit the preceding chat's destination
export function matchesTurn(data, messageId, { source, proposal, created }) {
  const rows = new Map()
  let last

  for (const line of data.split('\n')) {
    if (!line) {
      continue
    }

    const row = JSON.parse(line)

    if (row.isSidechain || row.sessionId !== source.sessionId || !row.uuid) {
      continue
    }

    if (rows.has(row.uuid)) {
      return false
    }

    rows.set(row.uuid, row)

    if (row.type === 'assistant' || row.type === 'user') {
      last = row
    }
  }

  const calls = last?.message?.content
  const permission = isClaudePermission(proposal.action)
  const tool = permission ? (proposal.action === 'bash' ? 'Bash' : proposal.toolName) : 'mcp__agentdeck_approvals__request'
  const input = permission ? proposal.input : proposal

  if ((permission && proposal.agentId) || last?.type !== 'assistant' || !Array.isArray(calls) ||
      !(Math.abs(Date.parse(last.timestamp) - created) <= 30_000) ||
      !calls.some(block => block.type === 'tool_use' && block.name === tool &&
        isDeepStrictEqual(block.input, input))) {
    return false
  }

  for (let row = last; row; row = rows.get(row.parentUuid)) {
    rows.delete(row.uuid)

    if (row.isCompactSummary || row.subtype === 'compact_boundary') {
      return false
    }

    if (row.type === 'user') {
      const blocks = row.message?.content

      if (Array.isArray(blocks) && blocks.length && blocks.every(b => b.type === 'tool_result')) {
        continue
      }

      return row.uuid === messageId && row.origin?.kind === 'peer'
    }
  }

  return false
}

export async function approvalOrigin(folder, request) {
  const { sessionId, cwd } = request.source

  if (!uuid.test(sessionId)) {
    return null
  }

  const file = await open(join(folder, 'origin-' + sessionId + '.json'), flags)
  let receipt

  try {
    const info = await file.stat()

    if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o077) || info.size > 1024) {
      return null
    }

    receipt = JSON.parse(await file.readFile('utf8'))
  } finally {
    await file.close()
  }

  const { threadId, messageId, offset } = receipt

  if (typeof threadId !== 'string' || !uuid.test(threadId) ||
      typeof messageId !== 'string' || !uuid.test(messageId) ||
      !Number.isSafeInteger(offset) || offset < 0) {
    return null
  }

  const root = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')
  const path = await claudeFile(root, sessionId, cwd)
  const log = await open(path, flags)

  try {
    const info = await log.stat()
    const length = info.size - offset

    if (!info.isFile() || info.uid !== process.getuid() || length <= 0 || length > 8 * 1024 * 1024) {
      return null
    }

    const data = Buffer.alloc(length)
    const { bytesRead } = await log.read(data, 0, length, offset)

    if (bytesRead !== length || data[length - 1] !== 10 || (await log.stat()).size !== info.size) {
      return null
    }

    return matchesTurn(data.toString('utf8'), messageId, request) ? threadId : null
  } finally {
    await log.close()
  }
}
