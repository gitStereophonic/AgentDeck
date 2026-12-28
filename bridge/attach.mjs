import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'
import { attachedScreen, screenDirectory, screenProgram, typeInput } from './screen.mjs'

const launcher = fileURLToPath(new URL('../bin/deck-attach', import.meta.url))
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/

export function attachable(job, agents) {
  return job.kind === 'background' && Number.isSafeInteger(job.pid) && job.pid > 1 &&
    Number.isSafeInteger(job.startedAt) && job.startedAt > 0 && typeof job.cwd === 'string' &&
    job.cwd.startsWith('/') && typeof job.sessionId === 'string' && uuid.test(job.sessionId) &&
    typeof job.id === 'string' && /^[a-f0-9]{8}$/.test(job.id) &&
    agents.filter(item => item.sessionId === job.sessionId || item.id === job.id ||
      item.pid === job.pid).length === 1
}

// Keep the Screen server as our child so cleanup can never target another terminal or the worker
export async function typeAttachedInput(id, text, recheck, direct) {
  if (typeof id !== 'string' || !uuid.test(id)) {
    return 'unsupported'
  }

  const directory = await screenDirectory(true)
  const name = 'deck-' + randomBytes(10).toString('hex')
  const child = spawn(screenProgram, [
    '-U', '-DmS', name, '-c', '/dev/null', '-t', name, process.execPath, launcher, id
  ], {
    stdio: 'ignore', env: { ...process.env, TERM: 'xterm-256color', SCREENDIR: directory }
  })
  const closed = new Promise(resolve => {
    child.once('error', resolve)
    child.once('exit', resolve)
  })
  const alive = () => child.pid && child.exitCode === null && child.signalCode === null
  const inspect = () => attachedScreen(child.pid, name, id)
  const deadline = Date.now() + 6000

  try {
    while (alive() && Date.now() < deadline) {
      await sleep(150)
      const screen = alive() && await inspect()

      if (!screen) {
        continue
      }

      const verify = async () => {
        if (!alive() || !await recheck() || !alive()) {
          return false
        }

        const next = await inspect()

        return alive() && next?.pid === screen.pid && next.inode === screen.inode && next.tty === screen.tty
      }

      return await typeInput(screen, text, verify, direct, deadline)
    }

    return 'unavailable'
  } finally {
    if (alive()) {
      child.kill('SIGTERM')
    }

    await closed
  }
}
