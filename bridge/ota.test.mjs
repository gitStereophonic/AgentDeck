import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { generateKeyPairSync, sign } from 'node:crypto'
import {
  closeSync, copyFileSync, linkSync, mkdirSync, mkdtempDisposableSync, openSync, readdirSync,
  readFileSync, renameSync, symlinkSync, writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import {
  archive, cleanArchive, markTested, preview, releaseNotes, releaseTag, savedDepth, saveDepth
} from '../firmware/archive.mjs'
import { cycleProfile, firstCompactBuild, header, signed } from '../firmware/ota-manifest.mjs'
import { archivePage, requestedFirmware, requestedManifest } from './device-control.mjs'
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

  return { directory, write, build, builtAt, privateKey, pem: publicKey.export({ type: 'spki', format: 'pem' }) }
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

function testImage(tag, host, publicKey, pair, variant = 0, cycle = false) {
  const image = Buffer.alloc(65536)
  image[0] = 0xe9
  image[12] = 9
  image[23] = 1
  image.writeUInt32LE(0xabcd5432, 32)
  image.write(tag, 64)
  image.write(host, 128)
  image.write(publicKey, 256)
  pair.copy(image, 1024)
  image[1100] = variant

  if (cycle) {
    image.write(cycleProfile, 1200)
  }

  digest(image.subarray(0, -32)).copy(image, image.length - 32)

  return image
}

function recovery(t) {
  const { directory, write, build, pem, privateKey } = fixture(t)
  const key = Buffer.alloc(32, 42)
  const host = 'test.invalid'
  write('../funnel', host)
  write('../key', key)

  function add(version, { tested = true, variant, tag = releaseTag(version), cycle = false } = {}) {
    const image = testImage(tag, host, pem, key, variant, cycle)
    const { bytes: legacy, notes } = build(version, image)
    const profile = cycle ? signed(header('ACY1', version, image.length, digest(image)), privateKey) : Buffer.alloc(0)
    const bytes = Buffer.concat([legacy, profile])
    write(version + '.adv', bytes)
    write(version + '.json', notes)

    if (tested) {
      markTested(version, directory)
    }

    return { image, bytes, notes, legacy, profile }
  }

  return { directory, key, add, write }
}

test('history defaults to five and a one-off preview never changes the saved depth', t => {
  const { directory, build, write } = fixture(t)

  for (let i = 1; i <= 6; i++) {
    build(i)
  }

  const names = readdirSync(directory)
  assert.equal(preview({ directory }).count, 1)
  assert.equal(saveDepth('2', directory), 2)
  assert.equal(preview({ directory }).count, 4)
  assert.equal(preview({ directory, keep: 1 }).count, 5)
  assert.equal(savedDepth(directory), 2)

  for (const value of [0, -2, 0.5, '1e2', '02', ' ', 'Infinity', '1000000000']) {
    assert.throws(() => saveDepth(value, directory))
    assert.throws(() => preview({ directory, keep: value }))
  }

  assert.equal(savedDepth(directory), 2)
  assert.deepEqual(readdirSync(directory), names)
  write('../ota-keep', 'invalid')
  assert.throws(() => preview({ directory }))
  assert.equal(saveDepth(5, directory), 5)
})

test('a shallow history protects the running build and a restorable predecessor after a downgrade', t => {
  const { directory, add, write } = recovery(t)
  const kept = current => preview({ directory, keep: 1, current }).rows
    .filter(row => row.retention === 'keep').map(row => row.build)
  add(35)
  add(36)
  add(37)
  add(38)
  assert.deepEqual(kept(), [38, 37])
  assert.deepEqual(kept('v1.25'), [38, 37, 36])
  assert.deepEqual(kept('37'), [38, 37, 36])
  assert.throws(() => kept('v1.99'))
  add(39, { tested: false })
  assert.deepEqual(kept(37), [39, 38, 37, 36])
  add(40, { tested: false })
  assert.deepEqual(kept(39), [40, 39, 38])
  write('../funnel', 'different.invalid')
  assert.deepEqual(kept(38), [40, 38, 37, 36, 35])
})

test('the previous test mark cannot hide an older compatible rollback image', t => {
  const { directory, add } = recovery(t)
  add(36)
  add(37, { tag: 'incompatible' })
  add(38)
  const plan = preview({ directory, keep: 1, current: 38 })
  assert.equal(plan.rollback, 36)
  assert.deepEqual(plan.files, [])
})

test('preview counts complete packages, signed notes and matching marks without touching unrelated files', t => {
  const { directory, add, write } = recovery(t)
  const { image, bytes, notes } = add(36)
  add(37)
  add(38)
  write('36.tmp', 'unpublished')
  write('36-other.tested', '')
  const names = readdirSync(directory)
  const plan = preview({ directory, keep: 1 })
  assert.equal(plan.count, 1)
  assert.equal(plan.bytes, bytes.length + Buffer.byteLength(notes))
  assert.deepEqual(plan.files.map(file => file.name), ['36.adv', '36.json', '36-' + digest(image).toString('hex') + '.tested'])
  assert.deepEqual(readdirSync(directory), names)
  write(plan.files[2].name, 'bad mark')
  assert.deepEqual(preview({ directory, keep: 1 }).files, [])
  assert.throws(() => preview({ directory, current: 36 }))
})

test('linked files and unverified notes are held out of the cleanup preview', t => {
  const { directory, build, write } = fixture(t)
  build(1)
  build(2)
  build(3)
  build(4)
  linkSync(new URL('1.adv', directory), new URL('other', directory))
  symlinkSync('other', new URL('2.json', directory))
  write('3.json', 'invalid')
  const plan = preview({ directory, keep: 1 })
  assert.deepEqual(plan.rows.map(row => row.retention), ['keep', 'hold', 'hold', 'hold'])
  assert.equal(plan.bytes, 0)
  assert.equal(plan.files.length, 0)
})

function terminal(answer) {
  const input = new PassThrough()
  const output = new PassThrough()
  input.isTTY = output.isTTY = true
  let shown
  output.on('data', chunk => {
    const phrase = chunk.toString().match(/"(delete [a-f0-9]{8})"/)?.[1]

    if (phrase) {
      assert.ok(shown?.files.length)
      const reply = answer(phrase, shown)
      setImmediate(() => input.end(reply + '\n'))
    }
  })

  return { input, output, show(plan) { shown = plan } }
}

test('cleanup needs an explicit running version and a fresh exact answer in a terminal', async t => {
  const { directory, add } = recovery(t)
  add(36)
  add(37)
  add(38)
  const files = readdirSync(directory)
  const args = { directory, keep: 1, current: 38 }
  await assert.rejects(cleanArchive({ directory }), /--current/)
  const pipe = terminal(() => assert.fail('unexpected prompt'))
  pipe.input.isTTY = false
  await assert.rejects(cleanArchive(args, pipe), /interactive terminal/)

  for (const reply of ['', 'yes', 'delete', 'delete 000000000']) {
    const result = await cleanArchive(args, terminal(() => reply))
    assert.equal(result.cancelled, true)
    assert.deepEqual(readdirSync(directory), files)
  }
})

test('confirmed cleanup removes only the previewed files and keeps the installed build and its rollback', async t => {
  const { directory, add, write } = recovery(t)
  const old = add(34)
  add(35, { tested: false })
  add(36)
  add(37)
  add(38)
  write('2.adv', 'corrupt')
  write('34.tmp', 'unpublished')
  write('note.txt', 'unrelated')
  const args = { directory, keep: 1, current: 'v1.25' }
  const plan = preview(args)
  const names = ['35.adv', '35.json', '34.adv', '34.json', '34-' + digest(old.image).toString('hex') + '.tested']
  const kept = readdirSync(directory).filter(name => !names.includes(name))
  const result = await cleanArchive(args, terminal((phrase, shown) => {
    assert.deepEqual(shown.files.map(file => file.name), names)

    return phrase
  }))
  assert.deepEqual(result, { removed: 5, bytes: plan.bytes })
  assert.deepEqual(readdirSync(directory), kept)
  assert.equal(preview(args).rollback, 36)
  assert.equal(preview(args).bytes, 0)
  assert.equal((await cleanArchive(args, terminal(() => assert.fail('empty plan')))).removed, 0)
})

test('changes after preview invalidate the entire cleanup before any removal', async t => {
  for (const change of ['publish', 'mark', 'depth', 'swap', 'link', 'metadata']) {
    const { directory, add, write } = recovery(t)
    add(34, { tested: false })
    add(35)
    add(36)
    add(37)
    const args = { directory, keep: 1, current: 37 }
    const initial = readdirSync(directory)
    const target = new URL('34.adv', directory)
    const actions = {
      publish: () => add(38),
      mark: () => markTested(34, directory),
      depth: () => saveDepth(4, directory),
      swap: () => {
        write('same.tmp', readFileSync(target))
        renameSync(new URL('same.tmp', directory), target)
      },
      link: () => {
        renameSync(target, new URL('saved.tmp', directory))
        symlinkSync('saved.tmp', target)
      },
      metadata: () => write('36.json', 'altered')
    }
    const ui = terminal(phrase => {
      actions[change]()

      return phrase
    })
    await assert.rejects(cleanArchive(args, ui), /Archive changed/, change)
    assert.ok(initial.every(name => readdirSync(directory).includes(name)), change)
  }
})

test('cleanup rejects a linked archive root', async t => {
  const { directory } = fixture(t)
  const alias = new URL('../alias/', directory)
  symlinkSync('ota', new URL('../alias', directory))
  await assert.rejects(cleanArchive({ current: 38, directory: alias }, terminal(() => '')), /OTA directory/)
})

test('an open candidate on the Mac prevents the whole batch', { skip: process.platform !== 'darwin' }, async t => {
  const { directory, add } = recovery(t)
  add(35)
  add(36)
  add(37)
  const names = readdirSync(directory)
  const fd = openSync(new URL('35.json', directory), 'r')
  t.after(() => closeSync(fd))
  const args = { directory, keep: 1, current: 37 }
  await assert.rejects(cleanArchive(args, terminal(phrase => phrase)), /in use/)
  assert.deepEqual(readdirSync(directory), names)
})

function request(op, current, target, hash = Buffer.alloc(0)) {
  const header = Buffer.alloc(9)
  header[0] = op
  header.writeUInt32LE(current, 1)
  header.writeUInt32LE(target, 5)

  return Buffer.concat([header, hash])
}

test('restore pages include only older, tested, compatible images with signed metadata', async t => {
  const { directory, key, add, write } = recovery(t)
  const list = () => archivePage(request(37, 38, 0), key, directory)
  assert.equal((await list()).length, 16)
  add(25)
  add(26, { tested: false })
  add(27, { tag: releaseTag(26) })
  write('28.json', add(28).notes.replace('Update lists', 'Different'))
  const corrupt = add(29).bytes
  corrupt[45] ^= 1
  write('29.adv', corrupt)
  const { image } = add(37)
  add(38)
  add(39)
  const page = await list()
  assert.equal(page.length, 66)
  assert.equal(page.toString('ascii', 0, 4), 'ADR1')
  assert.deepEqual([4, 8, 12, 16, 20].map(i => page.readUInt32LE(i)), [38, 0, 1, 37, image.length])
  assert.deepEqual(page.subarray(24, 56), digest(image))
  assert.equal(page.toString('ascii', 56), '2026-01-02')
  assert.equal(page.includes(key), false)
  assert.equal((await archivePage(request(37, 38, 0), Buffer.alloc(32, 43), directory)).length, 16)
  write('../funnel', 'changed.invalid')
  assert.equal((await list()).length, 16)
})

test('archive paging has fixed frame bounds and rejects invalid requests', async t => {
  const { directory, key, add } = recovery(t)

  for (let version = 26; version <= 34; version++) {
    add(version)
  }

  const first = await archivePage(request(37, 38, 0), key, directory)
  assert.equal(first.length, 416)
  assert.equal(first.readUInt32LE(12), 9)
  assert.equal(first.readUInt32LE(16), 34)
  const last = await archivePage(request(37, 38, 1), key, directory)
  assert.equal(last.length, 66)
  assert.equal(last.readUInt32LE(8), 1)
  assert.equal(last.readUInt32LE(16), 26)

  for (const data of [request(37, 38, 2), request(37, 37, 0), Buffer.of(37), request(8, 38, 0)]) {
    assert.equal((await archivePage(data, key, directory)).toString(), 'unavailable')
  }
})

test('only explicit restore can downgrade and it rechecks the exact image and test mark at transfer', t => {
  const { directory, key, add, write } = recovery(t)
  const { image } = add(37)
  const hash = digest(image)
  const restore = request(38, 38, 37, hash)
  const fetch = data => requestedFirmware(data, key, directory)
  assert.deepEqual(fetch(restore).image, image)
  assert.deepEqual(fetch(request(8, 36, 37)).image, image)

  for (const data of [request(8, 38, 37), request(8, 37, 37), request(38, 38, 37),
    request(8, 38, 37, hash), request(38, 37, 37, hash), request(38, 38, 37, Buffer.alloc(32))]) {
    assert.equal(fetch(data), null)
  }

  write('37-' + hash.toString('hex') + '.tested', 'invalid')
  assert.equal(fetch(restore), null)
  const replacement = add(37, { variant: 1, tested: false })
  const next = request(38, 38, 37, digest(replacement.image))
  assert.equal(fetch(next), null)
  markTested(37, directory)
  assert.equal(fetch(restore), null)
  assert.deepEqual(fetch(next).image, replacement.image)
  write('37.json', '{}')
  assert.equal(fetch(next), null)
})

test('the first cycle release supports legacy bootstrap and only compatible rollback targets', async t => {
  const { directory, key, add, write } = recovery(t)
  const fetch = data => requestedFirmware(data, key, directory)
  const info = version => requestedManifest(request(39, version, 0).subarray(0, 5), key, directory)
  const old = add(38)
  const first = add(41, { cycle: true })
  const bootstrap = fetch(request(8, 38, 41))
  assert.deepEqual(Buffer.concat([bootstrap.manifest, bootstrap.image]), first.legacy)
  assert.equal(info(38).toString('ascii', 0, 4), 'ADV1')
  assert.deepEqual(info(41), first.profile)
  assert.equal(info(39), null)
  assert.equal(requestedManifest(request(39, 41, 0), key, directory), null)
  assert.equal(fetch(request(38, 41, 38, digest(old.image))), null)
  assert.equal((await archivePage(request(37, 41, 0), key, directory)).readUInt32LE(12), 0)
  assert.equal(preview({ current: 41, directory }).rollback, undefined)

  const second = add(42, { cycle: true })
  assert.equal(fetch(request(8, 38, 41)), null)
  assert.deepEqual(fetch(request(8, 41, 42)).manifest, second.profile)
  assert.ok(!requestedFirmware(request(8, 41, 42), Buffer.alloc(32), directory))
  write('../key', Buffer.alloc(32, 10))
  assert.ok(!fetch(request(8, 41, 42)))
  assert.equal(info(41), null)
  write('../key', key)
  assert.equal(preview({ current: 42, directory }).rollback, undefined)
  assert.equal(fetch(request(38, 42, 41, digest(first.image))), null)
  assert.equal((await archivePage(request(37, 42, 0), key, directory)).readUInt32LE(12), 0)
  add(43, { cycle: true, tested: false })
  assert.equal(preview({ current: 43, directory }).rollback, 42)
  const page = await archivePage(request(37, 43, 0), key, directory)
  assert.equal(page.readUInt32LE(12), 1)
  assert.equal(page.readUInt32LE(16), 42)
  const restore = request(38, 43, 42, digest(second.image))
  assert.deepEqual(fetch(restore).manifest, second.profile)
  write('42.adv', second.legacy)
  assert.equal(fetch(restore), null)
  assert.equal(info(42), null)
  assert.equal((await archivePage(request(37, 43, 0), key, directory)).readUInt32LE(12), 0)
})

test('a release cannot lose, change or borrow its signed profile', t => {
  const { directory, key, add, write } = recovery(t)
  const old = add(38)
  const first = add(41, { cycle: true })
  const replacement = add(41, { cycle: true, variant: 2 })
  const altered = Buffer.from(first.profile)
  altered[44] ^= 1
  const badSignature = Buffer.from(first.profile)
  badSignature[badSignature.length - 1] ^= 1

  for (const trailer of [Buffer.alloc(0), altered, badSignature, replacement.profile,
    first.profile.subarray(0, -1), Buffer.concat([first.profile, Buffer.of(0)])]) {
    write('41.adv', Buffer.concat([first.legacy, trailer]))
    assert.throws(() => readPackage(41, directory), /cycle profile/)
    assert.equal(requestedFirmware(request(8, 38, 41), key, directory), null)
  }

  write('38.adv', Buffer.concat([old.bytes, first.profile]))
  assert.throws(() => readPackage(38, directory), /trailer/)
})

test('publish signs the cycle profile while keeping the bootstrap image intact', t => {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'agentdeck-release-'))
  t.after(() => temp.remove())
  const path = name => join(temp.path, name)
  mkdirSync(path('bridge'))
  mkdirSync(path('firmware/.pio/build/adv'), { recursive: true })

  for (const name of ['bridge/ota.mjs', 'firmware/archive.mjs', 'firmware/archive-cleanup.mjs',
    'firmware/release.mjs', 'firmware/ota-manifest.mjs']) {
    copyFileSync(new URL('../' + name, import.meta.url), path(name))
  }

  const run = (...args) => execFileSync(process.execPath, ['firmware/release.mjs', ...args], {
    cwd: temp.path, encoding: 'utf8', stdio: 'pipe'
  })
  const catalog = (...args) => execFileSync(process.execPath, ['firmware/archive.mjs', ...args], {
    cwd: temp.path, encoding: 'utf8', stdio: 'pipe'
  })
  const { version, tag, publicKey } = JSON.parse(run('prepare'))
  assert.equal(version, firstCompactBuild)
  assert.equal(tag, 'AgentDeck-ADV/000000042 v1.30')
  const pair = Buffer.alloc(32, 42)
  const host = 'test.invalid'
  writeFileSync(path('firmware/.agentdeck/key'), pair)
  writeFileSync(path('firmware/.agentdeck/funnel'), host)
  writeFileSync(path('firmware/.pio/build/adv/firmware.bin'), testImage(tag, host, publicKey, pair))
  assert.throws(() => run('publish'), /cycle support/)
  const image = testImage(tag, host, publicKey, pair, 0, true)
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
  assert.match(catalog('--set-keep', '2'), /Saved OTA history depth: 2/)
  assert.match(catalog('--keep', '1', '--current', 'v1.30'), /History depth: 1/)
  assert.match(catalog(), /History depth: 2/)
  assert.throws(() => catalog('--keep', '1', '--keep', '2'))
  assert.throws(() => catalog('--tested', '42', '--set-keep', '1'))
  assert.throws(() => catalog('--clean'), /--current/)
  assert.throws(() => catalog('--clean', '--tested', '42'))
  assert.throws(() => catalog('--clean', '--yes', '--current', '42'))
  assert.match(catalog('--clean', '--current', '42'), /Removed: 0 files/)
  assert.equal(savedDepth(directory), 2)
  assert.equal(archive(1, directory)[0].tested, false)
})
