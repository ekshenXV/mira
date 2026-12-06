import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { mkdir } from 'node:fs/promises'
await mkdir('build/qa', { recursive: true })
await build({
  stdin: {
    contents:
      "export * from './src/authority';export * from './src/crypto';export * from './src/network';export * from './src/protocol';export * from './src/chat-history'",
    resolveDir: process.cwd(),
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: 'build/qa/protocol.mjs',
})
globalThis.window = {}
const c = await import('../build/qa/protocol.mjs')
const key = c.generateSecretKey(),
  root = c.getPublicKey(key),
  memberKey = c.generateSecretKey(),
  member = c.getPublicKey(memberKey),
  session = c.encode(c.random(16)),
  room = crypto.randomUUID()
const a = { id: root, name: 'Хозяин', session },
  b = { id: member, name: 'Друг', session }
const invite = {
  v: 1,
  room,
  root,
  key: c.encode(c.random(32)),
  ticket: c.encode(c.random(32)),
  nodes: [],
  name: 'Комната',
}
test('plain and password invitations round trip; incorrect passwords fail', async () => {
  assert.deepEqual(await c.unpack(await c.pack(invite)), invite)
  const coded = await c.pack(invite, 'пример')
  assert.deepEqual(await c.unpack(coded, 'пример'), invite)
  await assert.rejects(c.unpack(coded, 'ошибка'))
  await assert.rejects(c.unpack(coded))
})
test('bounds, STUN URLs and member schemas', async () => {
  for (const i of [
    { ...invite, key: 'a' },
    { ...invite, nodes: ['http://example.org'] },
    { ...invite, nodes: ['wss://user:secret@example.org'] },
    { ...invite, v: 2 },
    { ...invite, name: 'x'.repeat(65) },
  ])
    assert.throws(() => c.validateInvite(i))
  await assert.rejects(c.unpack('x'.repeat(9000)))
  for (const x of ['stun:stun.l.google.com:19302', 'stun:[::1]:3478', 'stun:host'])
    assert.deepEqual(c.stunUrls([x]), [x])
  for (const x of ['https://bad', 'stun:one/path', 'stun:user@host', 'turn:host:3478'])
    assert.throws(() => c.stunUrls([x]))
  // An old invitation that still names a TURN server opens, and the server is dropped.
  assert.equal('turn' in c.validateInvite({ ...invite, turn: { urls: ['turn:host'], user: 'u', password: 'p' } }), false)
  for (const m of [
    { ...a, id: '?' },
    { ...a, name: 'x\u202ey' },
    { ...a, session: 'bad' },
  ])
    assert.equal(c.validMember(m), false)
})
test('AES-GCM binds discovery topic and authenticates body', async () => {
  const k = await c.aes(invite.key),
    s = await c.seal(k, { type: 'hello' }, room)
  assert.deepEqual(await c.unseal(k, s, room), { type: 'hello' })
  await assert.rejects(c.unseal(k, s, 'another room'))
  await assert.rejects(c.unseal(k, s.slice(0, -5) + 'AAAAA', room))
})
test('admission proof depends on identity, room and fresh session', async () => {
  const proof = await c.joinProof(invite.ticket, room, root, session)
  for (const args of [
    [invite.key, room, root, session],
    [invite.ticket, 'other', root, session],
    [invite.ticket, room, member, session],
    [invite.ticket, room, root, 'another'],
  ])
    assert.notEqual(await c.joinProof(...args), proof)
})
const base = { chain: [], head: c.snapshot(key, room, root, 1, [a, b]) }
test('room names are optional in old snapshots and authenticated in new snapshots', () => {
  const renamed = { chain: [], head: c.snapshot(key, room, root, 2, [a, b], 'Студия') }
  assert.equal(c.readView(base, room, root).name, undefined)
  assert.equal(c.readView(renamed, room, root, base).name, 'Студия')
  assert.equal(c.readView(base, room, root, renamed), null)
  const invalid = { chain: [], head: c.snapshot(key, room, root, 3, [a, b], ' ') }
  assert.equal(c.readView(invalid, room, root), null)
})
test('signed roster binds room, signer, member count and revision', () => {
  assert.equal(c.readView(base, room, root).members.length, 2)
  assert.equal(c.readView(base, 'other', root), null)
  assert.equal(c.readView(base, room, root, base), null)
  assert.equal(
    c.readView({ chain: [], head: c.snapshot(memberKey, room, root, 2, [b]) }, room, root),
    null,
  )
  const changed = JSON.parse(JSON.stringify(base))
  changed.head.content = '{}'
  assert.equal(c.readView(changed, room, root), null)
  for (const roster of [[a, a], [], Array(11).fill(a), [b]])
    assert.equal(
      c.readView({ chain: [], head: c.snapshot(key, room, root, 2, roster) }, room, root),
      null,
    )
})
test('delegation chain prevents rollback and forks after acceptance', () => {
  const grant = c.grant(key, room, root, member)
  const view = { chain: [grant], head: c.snapshot(memberKey, room, grant.id, 1, [a, b]) }
  assert.equal(c.readView(view, room, root, base).rev, 1)
  assert.equal(c.readView(base, room, root, view), null)
  const falseGrant = c.grant(memberKey, room, root, member)
  assert.equal(
    c.readView(
      { chain: [falseGrant], head: c.snapshot(memberKey, room, falseGrant.id, 1, [a, b]) },
      room,
      root,
    ),
    null,
  )
})
test('signed wire scope, malformed frames, duplicate paths and freshness', async () => {
  const bus = await c.Rendezvous.create(invite, key, root, {})
  const topic = await c.digest('meshtalk-1/' + room + '/' + invite.key),
    cipher = await c.seal(
      await c.aes(invite.key),
      { type: 'hello', member: b, head: '', proof: c.encode(c.random(32)) },
      topic,
    )
  let count = 0
  bus.onpacket = async () => {
    count++
  }
  const event = c.sign(memberKey, c.KIND, [['t', topic]], cipher)
  const good = JSON.stringify(event)
  for (const x of [
    null,
    '{',
    '[]',
    'null',
    'a'.repeat(30000),
    JSON.stringify({ ...event, sig: 'x' }),
    JSON.stringify(
      c.sign(
        memberKey,
        c.KIND,
        [
          ['t', topic],
          ['p', member],
        ],
        cipher,
      ),
    ),
    JSON.stringify({ ...event, created_at: 0 }),
  ])
    bus.receive(x)
  bus.receive(good)
  bus.receive(good)
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(count, 1)
})

test('short code binds the room, authority and active admission ticket', async () => {
  const code = await c.roomCode(room, root, invite.ticket)
  assert.ok(c.validCode(code))
  assert.equal(c.cleanCode(c.printCode(code).toLowerCase()), code)
  assert.equal(await c.roomCode(room, root, invite.ticket), code)
  for (const inputs of [[room, member, invite.ticket], [room, root, invite.key], [crypto.randomUUID(), root, invite.ticket]])
    assert.notEqual(await c.roomCode(...inputs), code)
  assert.ok(c.validPacket({type:'lookup',nonce:session},false))
  assert.equal(c.validPacket({type:'found',nonce:session,link:'x'},false),false)
  assert.equal(c.validPacket({type:'access',fromSession:session,toSession:session,code,ticket:invite.ticket},false),false)
})

test('pairwise signal encryption and packet schema reject other recipients and malformed bodies', async () => {
  const { v2 } = await import('nostr-tools/nip44')
  const bus = await c.Rendezvous.create(invite, key, root, {})
  const topic = await c.digest('meshtalk-1/' + room + '/' + invite.key)
  const roomKey = await c.aes(invite.key)
  const p = { type: 'restart', fromSession: session, toSession: session }
  assert.equal(c.validPacket(p, false), false)
  assert.equal(c.validPacket({ ...p, fromSession: 'old' }, true), false)
  const audio = { ...p, type: 'audio', muted: true, deaf: false, revision: 1 }
  assert.equal(c.validPacket(audio, true), true)
  assert.equal(c.validPacket(audio, false), false)
  assert.equal(c.validPacket({ ...audio, revision: -1 }, true), false)
  assert.equal(c.validPacket({ ...audio, revision: 1.5 }, true), false)
  assert.equal(c.validPacket({ ...audio, revision: '2' }, true), false)
  assert.equal(c.validPacket({ ...audio, muted: 1 }, true), false)
  // The sender's time zone only places them on the globe; anything odd is refused.
  for (const zone of ['Europe/Minsk', 'America/Argentina/Buenos_Aires', 'Etc/GMT+3', 'UTC'])
    assert.equal(c.validPacket({ ...audio, zone }, true), true, zone)
  for (const zone of ['', '../etc', 'Europe/<b>', 'A'.repeat(41), 3, 'Europe//Minsk'])
    assert.equal(c.validPacket({ ...audio, zone }, true), false, String(zone))
  // A nickname and a small photo; nothing that could break out of a CSS url() or bloat a packet.
  const profile = { ...p, type: 'profile', name: 'Паша', revision: 0 }
  assert.equal(c.validPacket(profile, true), true)
  assert.equal(c.validPacket(profile, false), false)
  assert.equal(c.validPacket({ ...profile, avatar: 'data:image/webp;base64,UklGRg==' }, true), true)
  for (const name of ['', '   ', 'x'.repeat(33), 'a‮b', 5])
    assert.equal(c.validPacket({ ...profile, name }, true), false, String(name))
  for (const avatar of ['data:image/svg+xml;base64,PHN2Zz4=', 'data:image/png;base64,AA")', 'https://x/y.png', 'data:image/png;base64,' + 'A'.repeat(9000), 7])
    assert.equal(c.validPacket({ ...profile, avatar }, true), false, String(avatar).slice(0, 40))
  assert.equal(c.validPacket({ ...profile, revision: -1 }, true), false)
  // A chat message: plain text up to 500 characters and 20 lines, always addressed to one session.
  const chat = { ...p, type: 'chat', id: session, text: 'Всем привет!' }
  assert.equal(c.validPacket(chat, true), true)
  assert.equal(c.validPacket(chat, false), false)
  assert.equal(c.validPacket({ ...chat, text: 'я'.repeat(500) }, true), true)
  assert.equal(c.validPacket({ ...chat, text: 'первая\nвторая' }, true), true)
  assert.equal(c.validPacket({ ...chat, text: Array(20).fill('я').join('\n') }, true), true)
  for (const text of ['', '   ', ' \n ', 'я'.repeat(501), Array(21).fill('я').join('\n'), 'a\rb', 'a\tb', 'a‮b', 5])
    assert.equal(c.validPacket({ ...chat, text }, true), false, String(text).slice(0, 20))
  assert.equal(c.validPacket({ ...chat, id: 'short' }, true), false)
  // A kept message is signed by its author for this room: changed text, another room or another
  // author's key fail, and so does anything malformed.
  const line = c.signLine(memberKey, room, session, 'Друг', 'Всем привет!')
  assert.equal(c.validLine(line), true)
  assert.equal(c.verifyLine(room, line), true)
  assert.equal(line.from, member)
  for (const forged of [{ ...line, text: 'Всем пока!' }, { ...line, name: 'Хозяин' }, { ...line, from: root }, { ...line, at: line.at + 1000 }])
    assert.equal(c.verifyLine(room, forged), false)
  assert.equal(c.verifyLine(crypto.randomUUID(), line), false)
  assert.equal(c.validPacket({ ...chat, name: line.name, at: line.at, sig: line.sig }, true), true)
  assert.equal(c.validPacket({ ...chat, sig: line.sig }, true), false)
  assert.equal(c.validPacket({ ...p, type: 'chatHave', have: [session] }, true), true)
  assert.equal(c.validPacket({ ...p, type: 'chatHave', have: Array(101).fill(session) }, true), false)
  assert.equal(c.validPacket({ ...p, type: 'chatLines', lines: [line] }, true), true)
  for (const bad of [[], [{ ...line, sig: 'x' }], [{ ...line, at: 1.5 }], [{ ...line, text: '' }], Array(101).fill(line)])
    assert.equal(c.validPacket({ ...p, type: 'chatLines', lines: bad }, true), false)
  assert.equal(
    c.validPacket({ ...p, type: 'ice', id: session, list: Array(49).fill({}) }, true),
    false,
  )
  const pair = v2.encrypt(JSON.stringify(p), v2.utils.getConversationKey(memberKey, root))
  const outsider = c.generateSecretKey()
  assert.throws(() => v2.decrypt(pair, v2.utils.getConversationKey(outsider, member)))
  let seen = 0
  bus.onpacket = async (from, received) => {
    assert.equal(from, member)
    assert.deepEqual(received, p)
    seen++
  }
  for (const body of [p, { pair: 'invalid' }, { pair }]) {
    const content = await c.seal(roomKey, body, topic)
    bus.receive(
      JSON.stringify(
        c.sign(
          memberKey,
          c.KIND,
          [
            ['t', topic],
            ['p', root],
          ],
          content,
        ),
      ),
    )
  }
  await new Promise((r) => setTimeout(r, 60))
  assert.equal(seen, 1)
})

test('relay packets name a member key and carry only audio legs', () => {
  const s = session
  const ask = { type: 'relayAsk', fromSession: s, toSession: s, source: root, sourceSession: s }
  assert.ok(c.validPacket(ask, true))
  assert.equal(c.validPacket(ask, false), false)
  assert.equal(c.validPacket({ ...ask, source: 'x' }, true), false)
  assert.equal(c.validPacket({ ...ask, sourceSession: 'old' }, true), false)
  assert.ok(c.validPacket({ type: 'relayStop', fromSession: s, toSession: s, source: root }, true))
  const leg = { type: 'leg', fromSession: s, toSession: s, source: root, id: s }
  assert.ok(c.validPacket({ ...leg, sdp: 'v=0' }, true))
  assert.ok(c.validPacket({ ...leg, end: true }, true))
  assert.ok(c.validPacket({ ...leg, list: [{ candidate: 'candidate:1', sdpMid: '0' }] }, true))
  assert.equal(c.validPacket({ ...leg, end: false }, true), false)
  assert.equal(c.validPacket({ ...leg, sdp: 'x'.repeat(14001) }, true), false)
  assert.equal(c.validPacket({ ...leg, list: [{ candidate: 1 }] }, true), false)
  assert.equal(c.validPacket({ ...leg, id: 'short' }, true), false)
})
