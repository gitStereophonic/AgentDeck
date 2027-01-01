import { execFile } from 'node:child_process'
import { constants, lstat, mkdir, mkdtemp, open, readdir, rmdir, unlink } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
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

async function processes(pids, signal) {
  const { stdout } = await run('/bin/ps', [
    '-ww', '-p', pids.join(','), '-o', 'uid=,pid=,ppid=,pgid=,tpgid=,tty=,comm='
  ], { timeout: 1000, signal })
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

export async function foregroundClaude(pid) {
  const child = (await processes([pid])).get(pid)

  return child?.name === 'claude' && child.foreground && child.tty !== '??'
}

// Bind the live process tree, never a project name, tab position or focused window
export async function screenTargets(agents, signal) {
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
    const children = await processes([...owners, ...active.map(item => item.pid)], signal)
    const parents = [...new Set(active.map(item => children.get(item.pid)?.parent).filter(Boolean))]
    const wrappers = parents.length ? await processes(parents, signal) : new Map()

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
      const { stdout } = await run('/usr/bin/pgrep', ['-P', String(owner)], { timeout: 1000, signal })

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

export async function attachedScreen(owner, name, id) {
  const onlyChild = async parent => {
    const { stdout } = await run('/usr/bin/pgrep', ['-P', String(parent)], { timeout: 1000 })

    return Number(stdout.trim())
  }

  try {
    const first = await onlyChild(owner)
    const wrapper = (await processes([first])).get(first)
    const pid = wrapper?.name === 'login' ? await onlyChild(first) : first
    const screen = (await screenTargets([{ kind: 'interactive', pid }])).get(pid)

    if (screen?.slot !== owner + '.' + name) {
      return null
    }

    const { stdout } = await run('/bin/ps', ['-ww', '-p', String(pid), '-o', 'args='], { timeout: 1000 })

    return stdout.trim() === 'claude attach ' + id ? { pid, ...screen } : null
  } catch {
    return null
  }
}

export function supportedSlash(text) {
  return text === '/compact' || text === '/context'
}

export function supportedInput(text) {
  return typeof text === 'string' && /^[ -~А-Яа-яЁё]{1,768}$/u.test(text) &&
    text === text.trim() && !/^[!/]/.test(text)
}

// Older macOS Screen writes the low byte of each Unicode cell in a hardcopy
function matchesPrompt(bytes, expected) {
  const utf8 = bytes.includes('❯')
  const lines = bytes.toString(utf8 ? 'utf8' : 'latin1').split(/\r?\n/)
  const border = utf8 ? /^─{10,}$/ : /^\x00{10,}$/
  const last = lines.findLastIndex(line => border.test(line))

  // A named Claude session puts its title into the top divider
  const bottom = lines[last]
  const prompt = utf8 ? /^❯[ \xa0]/ : /^o[ \xa0]/
  let first = last - 1

  while (first > 0 && lines[first].startsWith('  ')) {
    first--
  }

  const top = lines[first - 1]

  if (!top || top.length !== bottom.length || !top.startsWith(bottom.slice(0, 3)) || !top.endsWith(bottom[0])) {
    return false
  }

  if (!prompt.test(lines[first])) {
    return false
  }

  const wanted = utf8 ? expected : Buffer.from(expected, 'latin1').toString('latin1')
  let pos = 0

  for (let i = first; i < last; i++) {
    const part = lines[i].slice(2)

    // A soft wrap can consume the space between two words
    if (i !== first && wanted[pos] === ' ' && !wanted.startsWith(part, pos)) {
      pos++
    }

    if ((!part && last - first > 1) || !wanted.startsWith(part, pos)) {
      return false
    }

    pos += part.length
  }

  return pos === wanted.length
}

async function checkPrompt(send, expected) {
  // Stream only the visible window into memory, never persist a terminal log
  const folder = await mkdtemp(join(tmpdir(), 'deck-'))
  const pipe = join(folder, 'input')
  let reader

  try {
    await run('/usr/bin/mkfifo', ['-m', '600', pipe], { timeout: 1000 })
    reader = await open(pipe, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
    await send('hardcopy', pipe)
    const bytes = Buffer.alloc(128 * 1024)
    let offset = 0
    const deadline = Date.now() + 750

    while (offset < bytes.length && Date.now() < deadline) {
      const { bytesRead } = await reader.read(bytes, offset, bytes.length - offset, null)
        .catch(error => {
          if (error.code === 'EAGAIN') {
            return { bytesRead: -1 }
          }

          throw error
        })

      if (bytesRead > 0) {
        offset += bytesRead
      } else if (bytesRead === 0 && offset) {
        return matchesPrompt(bytes.subarray(0, offset), expected)
      } else {
        await sleep(15)
      }
    }

    return false
  } finally {
    await reader?.close()
    await unlink(pipe).catch(() => {})
    await rmdir(folder)
  }
}

export async function typeInput({ slot }, text, recheck, direct = false, readyBy = 0) {
  if (!(direct ? supportedInput(text) : supportedSlash(text)) || !/^\d+\.deck-[a-f0-9]{20}$/.test(slot)) {
    return 'unsupported'
  }

  const env = { ...process.env, SCREENDIR: await screenDirectory() }
  const send = (action, value) => run(screenProgram, ['-S', slot, '-p', '0', '-X', action, value],
    { env, timeout: 1000 })

  // A fresh attach client needs time to render the first prompt
  while (!await checkPrompt(send, '')) {
    if (Date.now() >= readyBy) {
      return 'unavailable'
    }

    await sleep(120)
  }

  if (readyBy && (!await recheck() || !await checkPrompt(send, ''))) {
    return 'unavailable'
  }

  if (direct) {
    // Keep every Screen command small, with one bracketed paste around the entire draft
    for (let i = 0; i < text.length; i += 120) {
      const start = i === 0 ? '\x1b[200~' : ''
      const end = i + 120 >= text.length ? '\x1b[201~' : ''
      await send('stuff', start + text.slice(i, i + 120) + end)
    }
  } else {
    await send('stuff', text)
  }

  await sleep(400)

  if (!await recheck() || !await checkPrompt(send, text)) {
    return 'uncertain'
  }

  await send('stuff', '\r')

  return 'submitted'
}
