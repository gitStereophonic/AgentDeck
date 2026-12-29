import assert from 'node:assert/strict'
import { createDecipheriv, createHash, createHmac } from 'node:crypto'
import { appendFile, mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { claudeVersion } from './activity.mjs'
import { redactCacheText } from './cache-redaction.mjs'
import { address } from './delivery.mjs'
import { command } from './device-control.mjs'
import { sessionHistory } from './inbox.mjs'

const pair = Buffer.alloc(32, 42)
const key = '0011223344556677'
const revision = 'ab'.repeat(32)
const message = { agent: 1, key, project: 'Demo', sessionName: 'Example', body: 'Hello', time: 1740000000000 }
const legacy = Buffer.from('1201' + key, 'hex')
const extended = Buffer.concat([legacy, Buffer.of(1)])

function snapshot(request = extended) {
  return command(request, [], undefined, pair)
}

function openSlot(packet) {
  assert.equal(packet[0], 18)
  assert.equal(packet.readUInt16LE(1), packet.length)
  const slot = packet.subarray(3, 4099)
  const storageKey = createHmac('sha256', pair).update('AgentDeck/offline-cache/v1').digest()
  const reader = createDecipheriv('aes-256-gcm', storageKey, slot.subarray(0, 12))
  reader.setAuthTag(slot.subarray(12, 28))

  return Buffer.concat([reader.update(slot.subarray(28)), reader.final()])
}

test('cache keeps prose, source paths and contextual Git object names', () => {
  for (const text of [
    'Осталось 4000 токенов контекста. Секретов нет',
    'Всё готово\nИсправлена обработка cookie\nТесты прошли',
    'Сменили пароль и проверили ключ доступа',
    'Токен доступа не найден',
    'Cookie handling was fixed',
    'Check password handling and token expiration',
    'Открой src/components/notifications/NotificationPanel.tsx',
    '/workspace/project/bridge/notifications/notification-panel.mjs:42',
    'Commit ' + 'a'.repeat(40),
    'HEAD: ' + '09'.repeat(32)
  ]) {
    assert.equal(redactCacheText(text), text)
  }
})

test('cache masks credentials even when their values resemble file paths or Git IDs', () => {
  for (const text of [
    'API_KEY=hidden', 'accessToken: hidden', 'MY_SECRET=hidden', '--password hidden',
    'токен: hidden', 'ключ доступа = hidden', 'Bearer hidden', 'Authorization: Basic hidden',
    'Cookie: a=hidden; b=hidden', 'https://demo:hidden@example.invalid/path',
    'https://example.invalid/?token=hidden&next=1', 'password:\n  hidden',
    'private_key: |\n  hidden\n  second-hidden', 'token=' + 'hidden'.repeat(10) + '/file.js',
    'password=one&hidden', 'token: Bearer hidden', 'password: one hidden', 'пароль hidden',
    'API key is hidden', 'токен — hidden', 'пароль:\n  one hidden\n  hidden',
    'Set-Cookie: a=hidden; b=hidden', 'AWS_SECRET_ACCESS_KEY=hidden', 'secret="one\\"hidden"',
    'Cookie: "hidden"; a=hidden', 'токен доступа: hidden', 'secret: hidden\n  hidden',
    'prefix ' + 'hidden'.repeat(9), 'ghp_hidden123456789', 'sk-hidden123456789',
    'eyJhidden123456789.short.signature', 'abc/ghp_hidden123456789/file.js'
  ]) {
    const result = redactCacheText('Before\n' + text + '\nAfter')
    assert.match(result, /^Before\n.*\[redacted\].*\nAfter$/s, text)
    assert.doesNotMatch(result, /hidden|signature/, text)
  }

  const hex = 'b'.repeat(40)
  assert.equal(redactCacheText('Commit ' + hex + ' token=' + hex), 'Commit ' + hex + ' token=[redacted]')
  assert.equal(redactCacheText(hex), '[redacted]')
  assert.equal(redactCacheText('{"password":"one two","ok":true}'), '{"password":"[redacted]","ok":true}')
  assert.equal(redactCacheText('password="one\ntwo" done'), 'password="[redacted]" done')
  assert.equal(redactCacheText('API_KEY="hidden\nhidden'), 'API_KEY="[redacted]')
  assert.equal(redactCacheText('HEAD=' + hex), 'HEAD=' + hex)
  assert.equal(redactCacheText('x'.repeat(38) + '=='), '[redacted]')
  assert.equal(redactCacheText('token=hidden and done'), 'token=[redacted] and done')
  assert.equal(redactCacheText('{"cookie":"hidden","ok":true}'), '{"cookie":"[redacted]","ok":true}')
})

test('cache hides complete and truncated private key blocks before fitting records', () => {
  const start = '-----BEGIN OPENSSH PRIVATE KEY-----'
  const end = '-----END OPENSSH PRIVATE KEY-----'
  assert.equal(redactCacheText('Before\n' + start + '\nshort\nlines\n' + end + '\nAfter'),
    'Before\n[redacted]\nAfter')
  assert.equal(redactCacheText('Before\n' + start + '\nshort\nlines'), 'Before\n[redacted]')
  assert.equal(redactCacheText('fragment\n' + end + '\nAfter'), '[redacted]\nAfter')
})

test('cache filters both labels and each record before encryption in both formats', async t => {
  const items = [
    { ...message, project: 'token=hidden', sessionName: 'secret: hidden', body: 'Ready\nAPI_KEY=hidden\nDone' },
    { ...message, body: 'Updated cookie handling' }
  ]
  t.mock.method(globalThis, 'fetch', () => Response.json({ items, cacheRevision: revision.slice(0, 16) }))

  for (const request of [legacy, extended]) {
    const plain = openSlot(await snapshot(request))
    assert.equal(plain.includes('hidden'), false)
    assert.equal(plain[15], 2)
    assert.ok(plain.includes('token=[redacted]'))
    assert.ok(plain.includes('secret: [redacted]'))
    assert.ok(plain.includes('Ready\nAPI_KEY=[redacted]\nDone'))
    assert.ok(plain.includes('Updated cookie handling'))
  }
})

test('only opted-in requests receive freshness data outside the original card slot', async t => {
  let cacheRevision = revision.slice(0, 16)
  t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(url, 'http://127.0.0.1:8764/history/1/' + key)

    return Response.json({ items: [message], cacheRevision })
  })
  const old = await snapshot(legacy)
  const packet = await snapshot()
  assert.equal(old.length, 4099)
  assert.equal(packet.length, 4124)
  const plain = openSlot(packet)
  assert.deepEqual(plain.subarray(15), openSlot(old).subarray(15))
  assert.equal(packet[4099], 1)
  assert.equal(packet.toString('hex', 4100, 4108), cacheRevision)
  assert.deepEqual(packet.subarray(4108), createHash('sha256').update(plain.subarray(99)).digest().subarray(0, 16))

  for (cacheRevision of [null, undefined]) {
    const unverified = await snapshot()
    assert.deepEqual(unverified.subarray(4099, 4108), Buffer.alloc(9))
    assert.deepEqual(unverified.subarray(4108), packet.subarray(4108))
  }

  cacheRevision = 'invalid'
  assert.equal(await snapshot(), null)
})

test('compare all visible records independently of titles, session state and filtered text', async t => {
  const items = [message, { ...message, user: true, body: 'Earlier' }]
  let cacheRevision = '01'.repeat(8)
  t.mock.method(globalThis, 'fetch', () => Response.json({ items, cacheRevision }))
  const token = async () => (await snapshot()).subarray(4108)
  const original = await token()
  items[0] = { ...message, sessionName: 'Renamed' }
  cacheRevision = '02'.repeat(8)
  assert.deepEqual(await token(), original)
  items[1].body = 'Changed'
  assert.notDeepEqual(await token(), original)
  items[1].body = 'secret: A'
  const filtered = await token()
  items[1].body = 'secret: B'
  assert.deepEqual(await token(), filtered)
  items[1].key = '88'.repeat(8)
  assert.equal(await snapshot(), null)
  items.length = 0
  assert.equal(await snapshot(), null)
})

test('reject unknown cache formats and invalid agents before reading history', async t => {
  t.mock.method(globalThis, 'fetch', () => assert.fail('Unexpected history read'))

  for (const request of [Buffer.concat([legacy, Buffer.of(2)]), Buffer.concat([extended, Buffer.of(1)]),
    Buffer.from('1202' + key + '01', 'hex'), legacy.subarray(0, 9)]) {
    assert.equal((await snapshot(request)).toString(), 'invalid')
  }
})

async function fixture(t, variable) {
  const root = await mkdtempDisposable(join(tmpdir(), 'agentdeck-cache-'))
  const original = process.env[variable]
  process.env[variable] = root.path
  t.after(async () => {
    if (original === undefined) {
      delete process.env[variable]
    } else {
      process.env[variable] = original
    }

    await root.remove()
  })

  return root.path
}

test('Claude can verify read-only messages but cannot certify a growing transcript', async t => {
  const root = await fixture(t, 'CLAUDE_CONFIG_DIR')
  const folder = join(root, 'projects', '-example')
  const path = join(folder, 'chat.jsonl')
  await mkdir(folder, { recursive: true })
  const line = JSON.stringify({ type: 'user', sessionId: 'chat', uuid: 'id', timestamp: '2026-01-01T00:00:00Z',
    message: { role: 'user', content: 'Hello' } }) + '\n'
  await writeFile(path, line)
  const version = await claudeVersion(root, 'chat', '/example')
  const row = { key, revision, [address]: { cwd: '/example', id: 'chat', version: [1, version] } }
  const read = () => sessionHistory([[row], []], 0, key)
  const saved = await read()
  assert.equal(saved.cacheRevision, revision.slice(0, 16))
  assert.equal(saved.writable, false)
  assert.equal(saved.items[0].revision, null)
  await appendFile(path, line.replace('Hello', 'Next'))
  const changed = await read()
  assert.equal(changed.items[0].body, 'Next')
  assert.equal(changed.cacheRevision, null)
})

test('Codex must match both the turn and its completion state in the history transaction', async t => {
  const root = await fixture(t, 'CODEX_HOME')
  const db = new DatabaseSync(join(root, 'thread_history_1.sqlite'))

  try {
    db.exec(`
      CREATE TABLE thread_turns(thread_id, turn_id, status, rollout_ordinal, completed_at, final_agent_item_id);
      CREATE TABLE thread_items(thread_id, turn_id, item_id, item_type, item_json, created_at_ms, rollout_ordinal);
      INSERT INTO thread_turns VALUES ('chat', 'turn', 'completed', 1, 1740000000, 'answer');
      INSERT INTO thread_items VALUES ('chat', 'turn', 'answer', 'agentMessage',
        '{"phase":"final_answer","text":"Hello"}', 1740000000000, 1);
    `)
  } finally {
    db.close()
  }

  const read = (version, status) => sessionHistory([[], [
    { key, revision, status, [address]: { id: 'chat', version } }
  ]], 1, key)
  assert.equal((await read('turn', 'completed')).cacheRevision, revision.slice(0, 16))
  assert.equal((await read('turn', 'inProgress')).cacheRevision, null)
  assert.equal((await read('previous', 'completed')).cacheRevision, null)
})
