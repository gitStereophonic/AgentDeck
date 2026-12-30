import assert from 'node:assert/strict'
import { generateKeyPairSync, verify } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { registerUtility, utilityImage } from '../firmware/utility.mjs'
import { cycleProfile, digest, slotSize } from '../firmware/ota-manifest.mjs'
import { requestedManifest } from './device-control.mjs'

function app(payload = '', size = 65536) {
  const image = Buffer.alloc(size)
  image[0] = 0xe9
  image[1] = 1
  image[12] = 9
  image[23] = 1
  image.writeUInt32LE(size - 80, 28)
  image.writeUInt32LE(0xabcd5432, 32)
  Buffer.from(payload).copy(image, 512)
  image[size - 33] = image.subarray(32, size - 48).reduce((sum, byte) => sum ^ byte, 0xef)
  digest(image.subarray(0, -32)).copy(image, size - 32)

  return image
}

function fixture(t) {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'agentdeck-utility-'))
  t.after(() => temp.remove())
  const root = pathToFileURL(temp.path + '/')
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const pair = Buffer.alloc(32, 42)
  const directory = new URL('ota/', root)
  mkdirSync(directory)
  writeFileSync(new URL('key', root), pair)
  writeFileSync(new URL('ota-public.pem', root), publicKey.export({ type: 'spki', format: 'pem' }))
  writeFileSync(new URL('ota-signing.pem', root), privateKey.export({ type: 'pkcs8', format: 'pem' }))
  const path = join(temp.path, 'Test-App.bin')
  const request = hash => requestedManifest(Buffer.concat([Buffer.of(40), hash]), pair, directory)

  return { root, publicKey, path, pair, request }
}

test('a paired lookup returns only the signed filename, profile, length and digest', t => {
  const { root, publicKey, path, pair, request } = fixture(t)
  const image = app('-----BEGIN PRIVATE KEY-----\0')
  const hash = digest(image)
  const hex = hash.toString('hex')
  writeFileSync(path, image)
  assert.equal(request(hash), null)
  assert.throws(() => registerUtility(path, '0'.repeat(64), root), /exact SHA/)
  registerUtility(path, hex, root)
  assert.throws(() => registerUtility(path, hex, root), /EEXIST/)
  const data = request(hash)
  const n = 44 + cycleProfile.length + 32
  assert.equal(data.toString('ascii', 0, 4), 'ADU1')
  assert.equal(data.readUInt32LE(4), 0)
  assert.equal(data.readUInt32LE(8), image.length)
  assert.deepEqual(data.subarray(12, 44), hash)
  assert.equal(data.toString('ascii', 44, n - 32), cycleProfile)
  assert.equal(data.toString('ascii', n - 32, n).split('\0')[0], 'Test-App.bin')
  assert.equal(data.length, n + 1 + data[n])
  assert.ok(verify('sha256', data.subarray(0, n), publicKey, data.subarray(n + 1)))
  assert.ok(!data.includes(pair))
  assert.deepEqual(readFileSync(path), image)
  assert.equal(request(hash.subarray(1)), null)
  writeFileSync(new URL('key', root), Buffer.alloc(32, 43))
  assert.equal(request(hash), null)
  writeFileSync(new URL('key', root), pair)
  const other = digest(app('different'))
  writeFileSync(new URL('utilities/' + other.toString('hex') + '.adu', root), data)
  assert.equal(request(other), null)

  for (const i of [0, 8, 12, 44, n - 32, n - 1, n, data.length - 1]) {
    const changed = Buffer.from(data)
    changed[i] ^= 1
    writeFileSync(new URL('utilities/' + hex + '.adu', root), changed)
    assert.equal(request(hash), null)
  }
})

test('registration refuses a linked source, unsafe name, mismatched signer and paired firmware', t => {
  const { root, path, pair, request } = fixture(t)
  const image = app()
  const hex = digest(image).toString('hex')
  writeFileSync(path, image)
  symlinkSync(path, path + '-link.bin')
  assert.throws(() => registerUtility(path + '-link.bin', hex, root))
  writeFileSync(path + '.txt', image)
  assert.throws(() => registerUtility(path + '.txt', hex, root), /basename/)
  const paired = app(pair)
  writeFileSync(path, paired)
  assert.throws(() => registerUtility(path, digest(paired).toString('hex'), root), /pairing/)
  const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  writeFileSync(new URL('ota-public.pem', root), publicKey.export({ type: 'spki', format: 'pem' }))
  writeFileSync(path, image)
  assert.throws(() => registerUtility(path, hex, root), /key mismatch/)
  assert.equal(request(digest(image)), null)
})

test('only whole ESP32-S3 applications with verified segments and digest are eligible', () => {
  assert.ok(utilityImage(app('', slotSize)))
  assert.ok(!utilityImage(app('', slotSize + 16)))
  assert.ok(!utilityImage(app('AgentDeck-ADV/000000041')))
  assert.ok(!utilityImage(app('-----BEGIN EC PRIVATE KEY-----\nsynthetic')))
  const valid = app()
  assert.ok(!utilityImage(Buffer.concat([valid, valid])))
  assert.ok(!utilityImage(valid.subarray(0, -16)))

  for (const index of [0, 1, 12, 23, 28, 31, 32, 450, valid.length - 39, valid.length - 33]) {
    const wrong = Buffer.from(valid)
    wrong[index] ^= 1
    digest(wrong.subarray(0, -32)).copy(wrong, wrong.length - 32)
    assert.ok(!utilityImage(wrong), 'modified offset ' + index)
  }

  valid[valid.length - 1] ^= 1
  assert.ok(!utilityImage(valid))
})
