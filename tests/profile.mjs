// Your nickname and photo: set from the menu under your name, seen by everyone in the room.
import assert from 'node:assert/strict'
import { deflateSync } from 'node:zlib'
import { setup, result } from './harness.mjs'

// A 300×200 PNG with a gradient, made here so the test needs no image file.
function png(w, h) {
  const crc = (b) => {
    let c = ~0
    for (const x of b) {
      c ^= x
      for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1))
    }
    return ~c >>> 0
  }
  const chunk = (type, data) => {
    const t = Buffer.concat([Buffer.from(type), data]),
      out = Buffer.alloc(8 + data.length + 4)
    out.writeUInt32BE(data.length, 0)
    t.copy(out, 4)
    out.writeUInt32BE(crc(t), 8 + data.length)
    return out
  }
  const raw = Buffer.alloc((w * 3 + 1) * h)
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) raw.set([(x * 255) / w, (y * 255) / h, 160], y * (w * 3 + 1) + 1 + x * 3)
  const head = Buffer.alloc(13)
  head.writeUInt32BE(w, 0)
  head.writeUInt32BE(h, 4)
  head.set([8, 2, 0, 0, 0], 8)
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])
}

const h = await setup()
const checks = []
const ok = (s) => (checks.push(s), console.log(s))
try {
  const a = await h.client('Павел'),
    b = await h.client('Аня')
  const link = await h.create(a)
  await h.joinRoom(b, link)
  await b.locator('.member').nth(1).waitFor()

  // The menu under your name opens with your photo and nickname on top, statuses below.
  await a.click('#presenceButton')
  await a.locator('#photoButton .photo-badge').waitFor()
  assert.equal(await a.textContent('#menuName'), 'Павел')
  assert.equal(await a.locator('.presence-list button[data-presence]').count(), 4)
  ok('the profile menu shows the photo with a camera badge, the nickname and the four statuses')

  // A new nickname: click it, type, Enter.
  await a.click('#nickButton')
  await a.fill('#nickField', '  Павел К.  ')
  await a.press('#nickField', 'Enter')
  assert.equal(await a.textContent('#profileName'), 'Павел К.')
  assert.equal(await a.isVisible('#presenceMenu'), true)
  await b.locator('.member .identity strong', { hasText: 'Павел К.' }).waitFor({ timeout: 15000 })
  ok('a new nickname shows at once in the top bar and in the other person’s room')

  // Escape cancels an edit without closing the menu.
  await a.click('#nickButton')
  await a.fill('#nickField', 'Другое')
  await a.press('#nickField', 'Escape')
  assert.equal(await a.textContent('#menuName'), 'Павел К.')
  assert.equal(await a.isVisible('#presenceMenu'), true)
  ok('Escape cancels the nickname edit and keeps the menu open')

  // A photo: picked, cropped to a square, compressed, and sent.
  await a.setInputFiles('#photoFile', { name: 'me.png', mimeType: 'image/png', buffer: png(300, 200) })
  await a.locator('#profileAvatar.has-photo').waitFor()
  const photo = await a.evaluate(() => JSON.parse(localStorage.getItem('preferences')).avatar)
  assert.match(photo, /^data:image\/(webp|jpeg);base64,/)
  assert.ok(photo.length <= 9000, 'photo ' + photo.length)
  await b.locator('.member .avatar.has-photo').waitFor({ timeout: 15000 })
  await b.locator('.side-member .mini-avatar.has-photo').waitFor({ timeout: 15000 })
  ok('a photo is cropped and compressed (' + photo.length + ' chars) and replaces the initials for everyone')

  // An empty nickname goes back to the account name.
  await a.click('#nickButton')
  await a.fill('#nickField', '')
  await a.press('#nickField', 'Enter')
  await b.locator('.member .identity strong', { hasText: /^Павел$/ }).waitFor({ timeout: 15000 })
  ok('an empty nickname returns to the account name')

  // A late joiner gets the current profile too.
  await a.click('#nickButton')
  await a.fill('#nickField', 'Паша')
  await a.press('#nickField', 'Enter')
  const c = await h.client('Ника')
  await h.joinRoom(c, link)
  await c.locator('.member .identity strong', { hasText: 'Паша' }).waitFor({ timeout: 20000 })
  ok('someone who joins later sees the current nickname')

  assert.deepEqual(h.errors, [])
  ok('no unhandled browser errors')
  await result('profile', checks)
} finally {
  await h.close()
}
