import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, mkdtemp, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { isDeepStrictEqual, promisify } from 'node:util'
import { projectTrust } from './approval-trust.mjs'

const temporary = process.platform === 'darwin' ? '/private/tmp' : '/tmp'
const prefix = 'agentdeck-scratch-'
const run = promisify(execFile)
const scanner = join(import.meta.dirname, 'scratch-scan.py')

function failure(code) {
  return Object.assign(new Error(code), { code })
}

function check(ok, code = 'scratch_changed') {
  if (!ok) {
    throw failure(code)
  }
}

function printable(value, limit) {
  return typeof value === 'string' && value.length <= limit && value.trim().length > 0 &&
    !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value)
}

// Keep timestamps of creation, never directory mtimes that change as the copy is populated
async function directory(path) {
  check(printable(path, 512) && path.startsWith('/') && path !== '/' && resolve(path) === path)
  const chain = []
  let current = ''

  for (const name of path.slice(1).split('/')) {
    current += '/' + name
    const item = await lstat(current, { bigint: true })
    check(item.isDirectory())
    const { dev, ino, birthtimeNs, uid, mode } = item
    chain.push({ dev, ino, birthtimeNs, uid, mode })
  }

  check(await realpath(path) === path)

  return chain
}

async function rootIdentity(path, parent) {
  const chain = await directory(path)
  const root = chain.pop()
  check(isDeepStrictEqual(chain, parent) && root.dev === parent.at(-1).dev &&
    root.uid === BigInt(process.getuid()) && (root.mode & 0o7777n) === 0o700n)

  return root
}

// Only the authenticated channel supplies the caller and only Bridge allocates paths
export function scratchRegistry({ identifySession, trust = projectTrust, base = temporary }) {
  const entries = new Map()
  const scanning = new Set()
  let creating = 0

  async function owner({ agent, id, cwd, pid, turn }) {
    check((agent === 0 || agent === 1) && printable(id, 64) && printable(cwd, 512) &&
      cwd !== homedir() && cwd !== base && !base.startsWith(cwd + '/') &&
      !cwd.startsWith(join(base, prefix)), 'invalid_session')

    if (agent === 1) {
      check(await trust(cwd) === 'trusted', 'untrusted_project')
    }

    const live = await identifySession({ agent, id, cwd, pid })
    check(live?.id === id && live.cwd === cwd && printable(live.session, 256), 'session_changed')
    const project = await directory(cwd)
    const binding = { agent, id, cwd, project }

    if (agent === 0) {
      check(Number.isSafeInteger(pid) && pid > 1 && live.pid === pid &&
        Number.isSafeInteger(live.startedAt) && live.startedAt > 0, 'session_changed')
      Object.assign(binding, { pid, startedAt: live.startedAt })
    } else {
      check(printable(live.turn, 128) && (turn === undefined || live.turn === turn), 'session_changed')
    }

    return { binding, session: live.session, turn: live.turn }
  }

  async function create(caller) {
    check(entries.size + creating < 256, 'scratch_limit')
    creating++

    try {
      const { binding } = await owner(caller)
      const parent = await directory(base)
      const { uid, mode } = parent.at(-1)
      check((uid === 0n && (mode & 0o1000n) !== 0n) ||
        (uid === BigInt(process.getuid()) && (mode & 0o777n) === 0o700n))
      const path = await mkdtemp(join(base, prefix))
      const root = await rootIdentity(path, parent)
      check(!entries.has(path))
      entries.set(path, { binding, parent, root })

      return path
    } finally {
      creating--
    }
  }

  async function inspect(caller, path) {
    const entry = entries.get(path)
    check(entry, 'scratch_unknown')
    const { binding, session, turn } = await owner(caller)
    check(isDeepStrictEqual(binding, entry.binding), 'session_changed')

    try {
      const current = await rootIdentity(path, entry.parent)
      check(isDeepStrictEqual(current, entry.root))
    } catch {
      // Never re-enable a registration after observing a missing or replaced root
      entries.delete(path)
      throw failure('scratch_changed')
    }

    check(entries.get(path) === entry, 'scratch_unknown')

    return { path, session, turn, dev: String(entry.root.dev), ino: String(entry.root.ino) }
  }

  async function scan(caller, path, signal) {
    check(!scanning.has(path) && scanning.size < 2, 'scratch_scanning')
    scanning.add(path)

    try {
      const identity = await inspect(caller, path)
      const args = ['-I', '-S', '-B', scanner, path, caller.cwd, identity.dev, identity.ino]
      let inventory

      try {
        const { stdout } = await run('/usr/bin/python3', args, {
          timeout: 60_000, maxBuffer: 32_768, signal,
          env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LC_ALL: 'C' }
        })
        inventory = JSON.parse(stdout)
      } catch (error) {
        throw failure(error.killed ? 'scratch_timeout' : 'scratch_incomplete')
      }

      check(!inventory.error, inventory.error)
      check(!signal?.aborted && isDeepStrictEqual(identity, await inspect(caller, path)), 'session_changed')

      return { ...identity, ...inventory }
    } finally {
      scanning.delete(path)
    }
  }

  // Invalidate in-flight lookups too, without touching the filesystem
  function revoke(path) {
    return entries.delete(path)
  }

  return { create, inspect, scan, revoke }
}

const fields = {
  create: [],
  inspect: ['path'],
  delete: ['path', 'target', 'digest'],
  verify: ['path', 'id', 'digest']
}

function valid(input) {
  const keys = input && typeof input.action === 'string' && Object.hasOwn(fields, input.action)
    ? fields[input.action] : null

  return keys && Object.keys(input).length === keys.length + 1 && keys.every(key => Object.hasOwn(input, key)) &&
    (!keys.includes('path') || (printable(input.path, 512) && input.path.startsWith('/'))) &&
    (!keys.includes('target') || input.target === 'scratch') &&
    (!keys.includes('digest') || (typeof input.digest === 'string' && /^[a-f0-9]{64}$/.test(input.digest))) &&
    (!keys.includes('id') || printable(input.id, 36))
}

function rejected(error) {
  const code = error?.code

  return typeof code === 'string' && /^(scratch_[a-z_]+|invalid_session|session_changed|untrusted_project)$/.test(code)
    ? code : 'scratch_incomplete'
}

// No grants survive a restart, and a grant alone never authorizes an operation
export function scratchRequests(registry, enqueue) {
  const grants = new Map()
  const busy = new Set()

  async function snapshot(source, path, signal) {
    const { agent, sessionId, cwd, pid, turn } = source
    const actor = { agent, id: sessionId, cwd, pid, turn }
    const { session, turn: live, ...tree } = await registry.scan(actor, path, signal)
    const owner = { agent, sessionId, cwd, pid, turn: live }
    const digest = createHash('sha256').update(JSON.stringify([owner, session, tree])).digest('hex')
    const view = {
      action: 'scratch', target: 'scratch', session, sessionId, cwd,
      input: { agent: agent === 1 ? 'Codex' : 'Claude', ...tree, digest }
    }

    return { source: owner, view }
  }

  async function check(source, proposal, signal) {
    try {
      const result = await snapshot(source, proposal.path, signal)

      return result.view.input.digest === proposal.digest ? result : { error: 'scope_changed' }
    } catch (error) {
      return { error: rejected(error) }
    }
  }

  async function request(source, input, signal) {
    if (!valid(input) || ![0, 1].includes(source?.agent) || signal.aborted) {
      return { status: 'invalid' }
    }

    const { action, path, digest, id } = input
    const { agent, sessionId, cwd, pid, turn } = source
    const actor = { agent, id: sessionId, cwd, pid, turn }

    if (busy.has(path) && action !== 'create') {
      return { status: 'scratch_busy' }
    }

    if (path) {
      busy.add(path)
    }

    try {
      if (action === 'create') {
        return { status: 'created', path: await registry.create(actor) }
      }

      if (action === 'inspect') {
        const { view } = await snapshot(source, path, signal)

        return { status: 'inspected', sessionId, cwd, session: view.session, ...view.input }
      }

      if (action === 'verify') {
        const grant = grants.get(path)

        if (!grant || id !== grant.id || digest !== grant.digest || grant.agent !== agent ||
            grant.sessionId !== sessionId || grant.cwd !== cwd || grant.pid !== pid) {
          return { status: 'scratch_unknown' }
        }

        grants.delete(path)
        clearTimeout(grant.timer)
        const current = await check(source, { path, digest }, signal)

        if (current.error || signal.aborted || performance.now() >= grant.until || !registry.revoke(path)) {
          return { status: 'stale', reason: current.error ?? 'expired' }
        }

        return { status: 'approved', action: 'delete', target: 'scratch', path, id, digest }
      }

      if (grants.has(path)) {
        return { status: 'verification_pending' }
      }

      const result = await enqueue(source, { action: 'scratch', path, digest }, signal, true)

      if (result.status !== 'approved') {
        return result
      }

      const timer = setTimeout(() => grants.delete(path), 120_000)
      timer.unref()
      grants.set(path, {
        id: result.id, agent, sessionId, cwd, pid, digest, timer, until: performance.now() + 120_000
      })

      return { status: 'verification_required', id: result.id, path, digest }
    } catch (error) {
      return { status: rejected(error) }
    } finally {
      busy.delete(path)
    }
  }

  // Show only the bound inventory. A full rescan still gates the decision and verify
  async function preview({ source, view }) {
    const { agent, sessionId, cwd, pid, turn } = source
    const { path, dev, ino } = view.input

    try {
      const current = await registry.inspect({ agent, id: sessionId, cwd, pid, turn }, path)

      return isDeepStrictEqual(current, { path, dev, ino, session: view.session, turn }) ? null : 'scope_changed'
    } catch (error) {
      return rejected(error)
    }
  }

  return { request, check, preview, active: () => busy.size > 0 || grants.size > 0 }
}
