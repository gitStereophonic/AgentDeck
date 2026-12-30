import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { lstatSync, readdirSync, realpathSync, unlinkSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'

const stat = path => lstatSync(path, { bigint: true, throwIfNoEntry: false })
const identity = s => s && [s.dev, s.ino, s.mode, s.uid, s.nlink, s.size, s.mtimeNs, s.ctimeNs]
const changed = 'Archive changed, review a new preview'

function archiveRoot(root) {
  const parent = stat(dirname(root))
  const dir = stat(root)

  if (!dir?.isDirectory() || !parent?.isDirectory() || realpathSync(root) !== root ||
      dir.dev !== parent.dev || [dir, parent].some(s => s.uid !== BigInt(process.getuid()) || (s.mode & 0o022n))) {
    throw new Error('Expected a private, locally owned OTA directory without links or mount points')
  }

  return [parent.dev, parent.ino, dir.dev, dir.ino]
}

function snapshot(root) {
  const id = archiveRoot(root)
  const names = readdirSync(root).sort()
  const settings = ['ota-keep', 'ota-public.pem', 'key', 'funnel']

  return {
    id, directory: identity(stat(root)),
    files: new Map(names.map(name => [name, identity(stat(join(root, name)))])),
    settings: settings.map(name => identity(stat(join(dirname(root), name))))
  }
}

function candidate(root, file, before) {
  if (!/^[1-9]\d{0,8}(?:\.adv|\.json|-[a-f0-9]{64}\.tested)$/.test(file.name)) {
    throw new Error('Unexpected archive filename')
  }

  const path = join(root, file.name)
  const s = stat(path)

  if (!s?.isFile() || s.dev !== before.id[2] || s.uid !== BigInt(process.getuid()) ||
      s.nlink !== 1n || s.size !== BigInt(file.bytes) || !isDeepStrictEqual(identity(s), before.files.get(file.name))) {
    throw new Error(changed)
  }

  return path
}

// Check every candidate before removing the first one, including files open in other Mac apps
function checkIdle(paths) {
  if (process.platform !== 'darwin') {
    return
  }

  for (let i = 0; i < paths.length; i += 64) {
    const check = spawnSync('/usr/sbin/lsof', ['-nP', '-Fp', ...paths.slice(i, i + 64)], {
      encoding: 'utf8', timeout: 5000
    })

    if (check.status !== 1 || check.stdout || check.stderr) {
      throw new Error('Archive files in use or unable to verify idle state')
    }
  }
}

function ask(input, output, phrase) {
  if (!input.isTTY || !output.isTTY) {
    throw new Error('Cleanup requires an interactive terminal')
  }

  return new Promise(resolve => {
    const prompt = createInterface({ input, output, terminal: true })
    prompt.once('close', () => resolve(false))
    prompt.once('SIGINT', () => prompt.close())
    prompt.question('Permanently remove the listed files? Type "' + phrase + '" to confirm: ', answer => {
      resolve(answer === phrase)
      prompt.close()
    })
  })
}

export async function confirmRemoval(directory, preview, { show, input = process.stdin, output = process.stdout }) {
  const root = resolve(fileURLToPath(directory))
  const before = snapshot(root)
  const plan = preview()
  show(plan, directory)

  if (!plan.files.length) {
    return { removed: 0, bytes: 0 }
  }

  const phrase = 'delete ' + randomBytes(4).toString('hex')

  if (!await ask(input, output, phrase)) {
    return { cancelled: true, removed: 0, bytes: 0 }
  }

  if (!isDeepStrictEqual(before, snapshot(root)) || !isDeepStrictEqual(plan, preview())) {
    throw new Error(changed)
  }

  checkIdle(plan.files.map(file => candidate(root, file, before)))

  if (!isDeepStrictEqual(before, snapshot(root))) {
    throw new Error(changed)
  }

  let removed = 0

  for (const file of plan.files) {
    try {
      if (!isDeepStrictEqual(before.id, archiveRoot(root))) {
        throw new Error(changed)
      }

      unlinkSync(candidate(root, file, before))
      removed++
    } catch (error) {
      throw new Error('Stopped at ' + file.name + ' after removing ' + removed + ' files: ' + error.message)
    }
  }

  return { removed, bytes: plan.bytes }
}
