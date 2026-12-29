import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { generateKeyPairSync, sign } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempDisposableSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { archive, markTested, releaseNotes } from '../firmware/archive.mjs'
import { digest, readPackage } from './ota.mjs'

function fixture(t) {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'agentdeck-ota-'))
  t.after(() => temp.remove())
  const directory = pathToFileURL(join(temp.path, 'ota') + '/')
  mkdirSync(directory)
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  writeFileSync(new URL('../ota-public.pem', directory), publicKey.export({ type: 'spki', format: 'pem' }))
  const write = (name, data) => writeFileSync(new URL(name, directory), data)
  const builtAt = new Date('2026-01-02T03:04:05Z')

  function build(version, content = 'fixture') {
    const image = Buffer.from(content)
    const header = Buffer.alloc(44)
    header.write('ADV1')
    header.writeUInt32LE(version, 4)
    header.writeUInt32LE(image.length, 8)
    const hash = digest(image)
    hash.copy(header, 12)
    const signature = sign('sha256', header, privateKey)
    const bytes = Buffer.concat([header, Buffer.from([signature.length]), signature, image])
    write(version + '.adv', bytes)

    return { bytes, notes: releaseNotes(version, hash, builtAt, 'Update lists', privateKey) }
  }

  return { directory, write, build, builtAt }
}

test('archive distinguishes legacy file dates from signed build notes without changing any package', t => {
  const { directory, write, build, builtAt } = fixture(t)
  assert.deepEqual(archive(1, directory), [])
  build(9)
  build(12)
  const { notes } = build(26)
  write('26.json', notes)
  write('27.tmp', 'unpublished')
  const files = readdirSync(directory)
  const rows = archive(2, directory)
  assert.deepEqual(rows.map(row => row.version), ['v1.14', 'v1.0', 'v9'])
  assert.deepEqual(rows.map(row => row.retention), ['keep', 'keep', 'older'])
  assert.deepEqual(rows.map(row => row.source), ['build', 'file', 'file'])
  assert.equal(rows[0].date, builtAt.toISOString())
  assert.equal(rows[0].notes, 'Update lists')
  assert.deepEqual(readdirSync(directory), files)
  assert.throws(() => archive(0, directory))
})

test('test marks protect an older build and never transfer to a replacement image', t => {
  const { directory, write, build } = fixture(t)
  build(26)
  write('25.json', build(25).notes)
  markTested(25, directory)
  markTested(25, directory)
  const tested = archive(1, directory)[1]
  assert.equal(tested.tested, true)
  assert.equal(tested.retention, 'keep')
  build(25, 'different image')
  const replaced = archive(1, directory)[1]
  assert.equal(replaced.tested, false)
  assert.equal(replaced.status, 'check metadata')
  assert.equal(replaced.notes, undefined)
  assert.equal(replaced.retention, 'hold')
})

test('corrupt packages and altered notes do not hide valid releases or expose unverified text', t => {
  const { directory, write, build } = fixture(t)
  build(11)
  write('12.json', build(12).notes.replace('Update lists', 'Untrusted'))
  const { bytes } = build(13)
  write('14.adv', bytes)
  bytes[bytes.length - 1] ^= 1
  write('13.adv', bytes)
  write('15.adv', Buffer.from('ADV1'))
  const invalid = build(16).bytes
  invalid[45] ^= 1
  write('16.adv', invalid)
  const rows = archive(1, directory)
  assert.deepEqual(rows.map(row => row.status), [
    'check package', 'check package', 'check package', 'check package', 'check metadata', 'signed'
  ])
  assert.equal(JSON.stringify(rows).includes('Untrusted'), false)
  assert.throws(() => markTested(13, directory))
  assert.throws(() => readPackage('../11', directory))
  assert.equal(readPackage(12, directory).image.toString(), 'fixture')
})

test('publish keeps the ADV1 image intact and adds signed notes in a private catalog', t => {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'agentdeck-release-'))
  t.after(() => temp.remove())
  const path = name => join(temp.path, name)
  mkdirSync(path('bridge'))
  mkdirSync(path('firmware/.pio/build/adv'), { recursive: true })

  for (const name of ['bridge/ota.mjs', 'firmware/archive.mjs', 'firmware/release.mjs']) {
    copyFileSync(new URL('../' + name, import.meta.url), path(name))
  }

  const run = (...args) => execFileSync(process.execPath, ['firmware/release.mjs', ...args], {
    cwd: temp.path, encoding: 'utf8', stdio: 'pipe'
  })
  const { version, tag, publicKey } = JSON.parse(run('prepare'))
  const pair = Buffer.alloc(32, 42)
  const host = 'test.invalid'
  writeFileSync(path('firmware/.agentdeck/key'), pair)
  writeFileSync(path('firmware/.agentdeck/funnel'), host)
  const image = Buffer.alloc(65536)
  image[0] = 0xe9
  image[12] = 9
  image[23] = 1
  image.writeUInt32LE(0xabcd5432, 32)
  image.write(tag, 64)
  image.write(host, 128)
  image.write(publicKey, 256)
  pair.copy(image, 1024)
  digest(image.subarray(0, -32)).copy(image, image.length - 32)
  writeFileSync(path('firmware/.pio/build/adv/firmware.bin'), image)
  const directory = pathToFileURL(path('firmware/.agentdeck/ota') + '/')
  assert.throws(() => run('publish', 'Bad\nnotes'))
  assert.deepEqual(archive(1, directory), [])
  run('publish', 'Проверка OTA')
  const [entry] = archive(1, directory)
  assert.equal(entry.notes, 'Проверка OTA')
  assert.equal(entry.build, version)
  assert.deepEqual(readPackage(version, directory).image, image)
  assert.equal(JSON.parse(run('prepare')).version, version + 1)
})
