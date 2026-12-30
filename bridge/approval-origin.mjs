import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { claudeFile } from './activity.mjs'
import { record } from './approval-diagnostics.mjs'
import { isClaudePermission } from './tool-permission.mjs'

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/
const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK

// Created only for a PermissionRequest from the authenticated hook socket
// Keep the original invocation and its lifetime out of previews and diagnostics
export function permissionSource(pid, request, signal) {
  const { sessionId, cwd, promptId } = request
  const source = { sessionId, cwd, pid }

  if (promptId === undefined || !['tool', 'bash'].includes(request.op)) {
    return source
  }

  const { op, input, toolName, mcpServer, agentId } = structuredClone(request)
  const expected = op === 'tool' ? { action: 'tool', toolName, input } : { action: 'bash', input }

  if (op === 'tool' && mcpServer !== undefined) {
    expected.mcpServer = mcpServer
  }

  let pinned
  source.hook = (owner, proposal, peer, last, recorded) => {
    if (signal.aborted || agentId !== undefined || owner.pid !== pid || owner.sessionId !== sessionId ||
        owner.cwd !== cwd || !isDeepStrictEqual(proposal, expected)) {
      return false
    }

    if (typeof promptId !== 'string' || !uuid.test(promptId) || peer.promptId !== promptId ||
        (peer.turnPromptId !== undefined && peer.turnPromptId !== promptId)) {
      record('permission_origin', 'prompt_mismatch')

      return false
    }

    // The journal may catch up, but a recorded call must never disappear or change
    if (pinned && (peer.uuid !== pinned.peer || (pinned.recorded && !recorded) ||
        (pinned.recorded === recorded && last.uuid !== pinned.last))) {
      return false
    }

    if (!pinned || pinned.recorded !== recorded) {
      record('permission_origin', recorded ? 'transcript' : 'live_hook')
      pinned = { peer: peer.uuid, last: last.uuid, recorded }
    }

    return true
  }

  return source
}

function results(row) {
  const blocks = row.message?.content

  return row.type === 'user' && Array.isArray(blocks) && blocks.length &&
    blocks.every(block => block.type === 'tool_result')
}

// Follow only the active tool call's parents. A later user turn, even in the
// same Claude process, must never inherit the preceding chat's destination
export function matchesTurn(data, messageId, { source, proposal, created }) {
  const rows = new Map()
  let last
  let prompt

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

    if (row.isCompactSummary || row.subtype === 'compact_boundary' || (row.type === 'user' && !results(row))) {
      prompt = row
    }

    if (row.type === 'assistant' || row.type === 'user') {
      last = row
    }
  }

  const permission = isClaudePermission(proposal.action)
  const hook = permission && source.hook

  if (prompt?.type !== 'user' || prompt.uuid !== messageId || prompt.origin?.kind !== 'peer' ||
      (permission && proposal.agentId)) {
    return false
  }

  const calls = last.type === 'assistant' && last.message?.content
  const recorded = Array.isArray(calls) && calls.some(block => block.type === 'tool_use')

  if (recorded) {
    const tool = permission ? (proposal.action === 'bash' ? 'Bash' : proposal.toolName)
      : 'mcp__agentdeck_approvals__request'
    const input = permission ? proposal.input : proposal

    if (!(Math.abs(Date.parse(last.timestamp) - created) <= 30_000) ||
        !calls.some(block => block.type === 'tool_use' && block.name === tool && isDeepStrictEqual(block.input, input))) {
      return false
    }
  } else if (!hook) {
    return false
  }

  const completed = new Set()

  for (let row = last; row; row = rows.get(row.parentUuid)) {
    rows.delete(row.uuid)

    if (row.isCompactSummary || row.subtype === 'compact_boundary') {
      return false
    }

    if (row === prompt) {
      return !hook || hook(source, proposal, row, last, recorded)
    }

    if (!recorded && results(row)) {
      for (const block of row.message.content) {
        completed.add(block.tool_use_id)
      }
    }

    // A completed MCP approval may precede the next permission in the same turn
    if (!recorded && row.type === 'assistant') {
      const blocks = row.message?.content

      if (!Array.isArray(blocks) || blocks.some(b => b.type === 'tool_use' && (!b.id || !completed.has(b.id)))) {
        return false
      }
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
