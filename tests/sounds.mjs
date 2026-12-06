// Interface sounds: your arrival and departure, others coming and going, your own toggles, and a
// dropped line.
import assert from 'node:assert/strict'
import { setup, result, delay } from './harness.mjs'

const h = await setup()
const checks = []
const ok = (s) => (checks.push(s), console.log(s))
const heard = (p) => p.evaluate(() => window.cues.splice(0))
const listen = (p) => p.evaluate(() => {
  window.cues = []
  window.sounds = []
  addEventListener('mira-cue', (e) => cues.push(e.detail))
  addEventListener('mira-sound', (e) => sounds.push(e.detail))
})
try {
  const a = await h.client('Павел'),
    b = await h.client('Аня'),
    c = await h.client('Ника')
  for (const p of [a, b, c]) await listen(p)
  const link = await h.create(a)
  await a.waitForFunction(() => cues.includes('join'))
  assert.deepEqual(await heard(a), ['join'])
  ok('entering a room chimes once')

  await h.joinRoom(b, link)
  await b.waitForFunction(() => cues.includes('join'))
  await a.waitForFunction(() => cues.includes('peerJoin'), null, { timeout: 15000 })
  assert.deepEqual(await heard(a), ['peerJoin'])
  assert.deepEqual(await heard(b), ['join'])
  ok('someone joining sounds once for those already there; the newcomer hears only their own arrival')

  await a.click('#dockMute')
  await a.click('#dockMute')
  await a.click('#dockDeaf')
  assert.deepEqual(await heard(a), ['mute', 'unmute', 'deafen'])
  ok('each press of the microphone and sound buttons sounds once')

  // Deafened, the call itself stays silent.
  await h.joinRoom(c, link)
  await a.locator('.member').nth(2).waitFor({ timeout: 15000 })
  await delay(800)
  assert.deepEqual(await heard(a), [])
  await a.click('#dockDeaf')
  assert.deepEqual(await heard(a), ['undeafen'])
  ok('with sound off nobody’s arrival is sounded')

  await b.click('#leaveRoom')
  await b.waitForFunction(() => cues.includes('leave'))
  await a.waitForFunction(() => cues.includes('peerLeave'), null, { timeout: 15000 })
  assert.deepEqual(await heard(a), ['peerLeave'])
  ok('leaving sounds the way out, and the others hear a softer falling tone')

  // A dropped line: every voice route reads as down, as when the network goes, then comes back.
  await a.locator('.member small', { hasText: 'На связи' }).first().waitFor({ timeout: 15000 })
  await heard(c)
  await a.evaluate(() => {
    // The harness wraps RTCPeerConnection, so the real getter sits further up the chain.
    let proto = RTCPeerConnection.prototype,
      d
    while (!(d = Object.getOwnPropertyDescriptor(proto, 'connectionState'))) proto = Object.getPrototypeOf(proto)
    const real = d.get
    Object.defineProperty(RTCPeerConnection.prototype, 'connectionState', {
      configurable: true,
      get() {
        return window.lineDown ? 'disconnected' : real.call(this)
      },
    })
    window.lineDown = true
  })
  await delay(1500)
  assert.deepEqual(await heard(a), [])
  await a.waitForFunction(() => cues.includes('lost'), null, { timeout: 10000 })
  await a.evaluate(() => (window.lineDown = false))
  await a.waitForFunction(() => cues.includes('restored'), null, { timeout: 10000 })
  assert.deepEqual(await heard(a), ['lost', 'restored'])
  assert.deepEqual(await heard(c), [])
  ok('a dropped line stays quiet for a short blip, then sounds once, and again when voice is back')

  // Every cue really played: the bundled Opus files decode to sounds of the pack's lengths.
  const played = await a.evaluate(() => sounds)
  assert.deepEqual(
    played.map((x) => x.cue),
    ['join', 'peerJoin', 'mute', 'unmute', 'deafen', 'undeafen', 'peerLeave', 'lost', 'restored'],
  )
  for (const { cue, seconds, level } of played) {
    assert.ok(seconds > 0.18 && seconds < 0.7, cue + ' ' + seconds)
    assert.ok(Math.abs(level - 0.3) < 0.01, cue + ' level ' + level)
  }
  ok('each cue decodes and plays at 30%: ' + played.map((x) => x.cue + ' ' + x.seconds.toFixed(2) + ' s').join(', '))
  const tone = (cue) => played.find((x) => x.cue === cue).tone
  assert.equal(tone('mute'), tone('deafen'))
  assert.equal(tone('unmute'), tone('undeafen'))
  assert.notEqual(tone('mute'), tone('unmute'))
  ok('the microphone and the sound share one pair of tones, off and on')

  assert.deepEqual(h.errors, [])
  ok('no unhandled browser errors')
  await result('sounds', checks)
} finally {
  await h.close()
}
