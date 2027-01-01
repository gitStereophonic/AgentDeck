import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { diagnosticError, record, step } from './approval-diagnostics.mjs'

function running(pid) {
  try {
    process.kill(pid, 0)

    return true
  } catch (error) {
    if (error.code !== 'ESRCH' && error.code !== 'EPERM') {
      throw error
    }

    return false
  }
}

async function inspectSockets(pids) {
  const { stdout } = await promisify(execFile)('/usr/sbin/lsof',
    ['-nP', '-a', '-p', pids.join(','), '-U', '-Fn'], { timeout: 2000 })

  return stdout
}

async function socketOwners(dir, pids, alive, inspect) {
  let output

  try {
    output = await inspect(pids)
  } catch (error) {
    if (error.code !== 1 || error.killed || error.signal || error.stderr?.trim()) {
      throw error
    }

    // lsof can exit 1 when a reused PID exits between the two probes
    const remaining = pids.filter(alive)

    if (remaining.length === pids.length) {
      throw error
    }

    if (!remaining.length) {
      return []
    }

    record('socket_scan', 'pid_exited')
    output = await inspect(remaining)
    pids = remaining
  }

  const owners = new Set()
  let pid

  for (const line of output.split('\n')) {
    if (/^p\d+$/.test(line)) {
      pid = Number(line.slice(1))
    } else if (pid && line === 'n' + join(dir, pid + '.sock')) {
      owners.add(pid)
    }
  }

  return pids.filter(candidate => owners.has(candidate))
}

export async function selectSocket(dir, names, { alive = running, inspect = inspectSockets } = {}) {
  const candidates = names.filter(name => /^[1-9]\d*\.sock$/.test(name))
    .map(name => Number(name.slice(0, -5))).filter(pid => pid <= 0x7fffffff && alive(pid))
  const live = candidates.length > 1
    ? await step('socket_owners', () => socketOwners(dir, candidates, alive, inspect)) : candidates

  if (live.length !== 1) {
    throw diagnosticError(live.length ? 'multiple_bridges' : 'bridge_missing')
  }

  return join(dir, live[0] + '.sock')
}

export async function listenForApprovals(server, path) {
  server.listen(path)
  await once(server, 'listening')
  const bound = lstatSync(path, { bigint: true })

  function ready() {
    try {
      const current = lstatSync(path, { bigint: true })

      return server.listening && current.isSocket() && current.uid === BigInt(process.getuid()) &&
        current.dev === bound.dev && current.ino === bound.ino
    } catch {
      return false
    }
  }

  async function close() {
    // Node unlinks a Unix listener by name when closing it
    if (!ready()) {
      throw diagnosticError('socket_changed')
    }

    await server[Symbol.asyncDispose]()
  }

  return { ready, close }
}
