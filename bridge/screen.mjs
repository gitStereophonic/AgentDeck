import { execFile } from 'node:child_process'
import { lstat, mkdir, readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
const directory = join(homedir(), '.local', 'share', 'agentdeck', 'screen')
export const screenProgram = '/usr/bin/screen'

export async function screenDirectory(create = false) {
  if (create) {
    await mkdir(directory, { recursive: true, mode: 0o700 })
  }

  const info = await lstat(directory)

  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077)) {
    throw new Error('Expected a private Screen directory owned by the current user')
  }

  return directory
}

async function processes(pids) {
  const { stdout } = await run('/bin/ps', [
    '-ww', '-p', pids.join(','), '-o', 'uid=,pid=,ppid=,pgid=,tpgid=,tty=,comm='
  ], { timeout: 1000 })
  const entries = new Map()

  for (const line of stdout.trim().split('\n')) {
    const [uid, pid, parent, group, foreground, tty, ...path] = line.trim().split(/\s+/)
    const name = basename(path.join(' '))

    if (Number(uid) === process.getuid() || (uid === '0' && name === 'login')) {
      entries.set(Number(pid), {
        parent: Number(parent), foreground: group === foreground && Number(group) > 0,
        tty, name
      })
    }
  }

  return entries
}

// Bind the live process tree, never a project name, tab position or focused window
export async function screenTargets(agents) {
  const targets = new Map()
  const active = agents.filter(item => item.kind === 'interactive' &&
    Number.isSafeInteger(item.pid) && item.pid > 1)

  if (!active.length) {
    return targets
  }

  try {
    const dir = await screenDirectory()
    const slots = (await readdir(dir)).filter(name => /^\d+\.deck-[a-f0-9]{20}$/.test(name))

    if (!slots.length) {
      return targets
    }

    const owners = slots.map(name => Number(name.split('.')[0]))
    const children = await processes([...owners, ...active.map(item => item.pid)])
    const parents = [...new Set(active.map(item => children.get(item.pid)?.parent).filter(Boolean))]
    const wrappers = parents.length ? await processes(parents) : new Map()

    for (const { pid } of active) {
      const child = children.get(pid)

      if (child?.name !== 'claude' || !child.foreground || child.tty === '??') {
        continue
      }

      // macOS Screen can insert /usr/bin/login between Screen and the foreground job
      const parent = wrappers.get(child.parent)
      const owner = parent?.name === 'login' && parent.tty === child.tty ? parent.parent : child.parent
      const matches = slots.filter(name => name.startsWith(owner + '.'))

      if (matches.length !== 1 || children.get(owner)?.name.toLowerCase() !== 'screen') {
        continue
      }

      // A second window makes the Screen address ambiguous, even if it only runs a shell
      const { stdout } = await run('/usr/bin/pgrep', ['-P', String(owner)], { timeout: 1000 })

      if (stdout.trim() !== String(owner === child.parent ? pid : child.parent)) {
        continue
      }

      const slot = matches[0]
      const info = await lstat(join(dir, slot))

      if ((info.isFIFO() || info.isSocket()) && info.uid === process.getuid() && !(info.mode & 0o077)) {
        targets.set(pid, { slot, tty: child.tty, inode: info.ino })
      }
    }
  } catch {
    // Screen may be absent or closing while the regular Relay remains available
    return new Map()
  }

  return targets
}
