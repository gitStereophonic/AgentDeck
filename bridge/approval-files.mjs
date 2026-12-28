import { createHash } from 'node:crypto'
import { lstat, readdir, realpath } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'

// Only metadata is inspected. The Bridge never removes anything
export async function deletionScope(root, text) {
  const paths = text.split('\n')
  const base = await realpath(root)
  const device = (await lstat(base, { bigint: true })).dev
  const hash = createHash('sha256')
  const deadline = performance.now() + 6000
  const items = []
  let count = 0

  if (base === sep || paths.length > 32 || new Set(paths).size !== paths.length) {
    throw new Error('Invalid deletion list')
  }

  async function scan(path, item) {
    if (++count > 50000 || performance.now() > deadline || /(?:^|\/)\.git(?:\/|$)/i.test(path)) {
      throw new Error('Unsafe or incomplete inventory')
    }

    const info = await lstat(path, { bigint: true })

    if (info.dev !== device || info.uid !== BigInt(process.getuid()) ||
        (!info.isFile() && !info.isDirectory())) {
      throw new Error('Unsupported object')
    }

    hash.update(JSON.stringify([path, ...[info.dev, info.ino, info.mode, info.size,
      info.ctimeNs, info.mtimeNs].map(String)]))

    if (info.isFile()) {
      item.files++
      item.bytes += Number(info.size)

      return 'file'
    }

    if (await realpath(path) !== path) {
      throw new Error('Directory changed')
    }

    const names = await readdir(path)

    for (const name of names.sort()) {
      if (name.includes('\ufffd')) {
        throw new Error('Unreadable path')
      }

      await scan(join(path, name), item)
    }

    return 'directory'
  }

  for (const path of paths) {
    if (!path.startsWith(base + sep) || resolve(path) !== path || path.trim() !== path ||
        /[*?\[\]{}]/.test(path) || paths.some(other => path.startsWith(other + sep)) ||
        await realpath(path) !== path) {
      throw new Error('Expected distinct literal paths below root')
    }

    const item = { path, files: 0, bytes: 0 }
    item.type = await scan(path, item)
    items.push(item)
  }

  return { items, digest: hash.digest('hex') }
}
