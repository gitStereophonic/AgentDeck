import { execFile } from 'node:child_process'
import { createHmac, timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import { foregroundClaude } from './screen.mjs'

const run = promisify(execFile)

// Only the paired device service may request a close, even on loopback
export function closeProof(pairKey, body) {
  return createHmac('sha256', pairKey).update('AgentDeck/close/v1\n').update(body).digest('hex')
}

export async function verifyClose(body, proof) {
  if (typeof proof !== 'string' || !/^[a-f0-9]{64}$/.test(proof)) {
    return false
  }

  const key = await readFile(new URL('../firmware/.agentdeck/key', import.meta.url)).catch(() => null)

  return key?.length === 32 && timingSafeEqual(Buffer.from(closeProof(key, body)), Buffer.from(proof))
}

export async function stopClaude({ kind, pid, job }, recheck) {
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) {
    return 'unsupported'
  }

  if (kind === 'interactive') {
    if (!await foregroundClaude(pid)) {
      return 'unavailable'
    }
  } else if (kind !== 'background' || typeof job !== 'string' || !/^[a-f0-9]{8}$/i.test(job)) {
    return 'unsupported'
  }

  if (!await recheck()) {
    return 'stale'
  }

  // Never signal a process group, force an exit or retry an unconfirmed stop
  if (kind === 'interactive') {
    if (!await foregroundClaude(pid)) {
      return 'unavailable'
    }

    process.kill(pid, 'SIGTERM')
  } else {
    await run('claude', ['stop', job], { timeout: 6000 })
  }

  for (let i = 0; i < 24; i++) {
    await sleep(250)

    try {
      process.kill(pid, 0)
    } catch (error) {
      return error.code === 'ESRCH' ? 'closed' : 'uncertain'
    }
  }

  return 'uncertain'
}
