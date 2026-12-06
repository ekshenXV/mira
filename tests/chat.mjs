// Room chat: Enter opens it, a line reaches everyone in the call, nothing shows on the scene while
// it is closed, the chat button counts what came in meanwhile, those lines carry a fading mark
// when it opens, and test participants chat too.
import assert from 'node:assert/strict'
import { setup, result, delay } from './harness.mjs'

const h = await setup()
const checks = []
const ok = (s) => (checks.push(s), console.log(s))
const lines = (p) => p.evaluate(() => [...document.querySelectorAll('#chatFeed .chat-text')].map((n) => n.closest('.chat-msg').querySelector('b').textContent + ': ' + n.textContent))
const fresh = (p) => p.evaluate(() => [...document.querySelectorAll('#chatFeed .chat-msg.is-new')].map((n) => [...n.querySelectorAll('.chat-text')].map((t) => t.textContent).join(' | ')))
const unread = (p, n) => p.waitForFunction((n) => { const b = document.getElementById('chatBadge'); return !b.hidden && b.textContent === n }, n, { timeout: 10000 })
const open = (p) => p.evaluate(() => document.getElementById('chat').classList.contains('open'))
try {
  const a = await h.client('Павел'),
    b = await h.client('Аня'),
    c = await h.client('Ника')
  const link = await h.create(a)
  await h.joinRoom(b, link)
  await h.joinRoom(c, link)
  await a.locator('.member').nth(2).waitFor({ timeout: 15000 })
  await b.locator('.member').nth(2).waitFor({ timeout: 15000 })
  await c.locator('.member').nth(2).waitFor({ timeout: 15000 })

  // Enter on the call opens the field; Enter sends and keeps it open; Escape closes.
  await a.mouse.click(5, 300)
  await a.keyboard.press('Enter')
  assert.equal(await open(a), true)
  assert.equal(await a.evaluate(() => document.activeElement.id), 'chatInput')
  await a.keyboard.type('Всем привет!')
  await a.keyboard.press('Enter')
  assert.equal(await a.inputValue('#chatInput'), '')
  assert.equal(await open(a), true)
  await a.keyboard.press('Escape')
  assert.equal(await open(a), false)
  ok('Enter opens the chat, Enter sends and clears the field, Escape closes it')

  for (const p of [b, c]) await unread(p, '1')
  for (const p of [a, b, c]) assert.equal(await p.locator('#chatFeed .chat-text').count(), 0)
  assert.equal(await a.isVisible('#chatBadge'), false)
  ok('closed, the scene stays clear; the others see one unread on the chat button')

  // A mouse-clicked button does not keep Enter: it opens the chat instead of pressing the button again.
  await b.click('#dockMute')
  await b.keyboard.press('Enter')
  assert.equal(await open(b), true)
  assert.equal(await b.isVisible('#chatBadge'), false)
  assert.deepEqual(await lines(b), ['Павел: Всем привет!'])
  assert.deepEqual(await fresh(b), ['Всем привет!'])
  await b.keyboard.type('Привет, слышу хорошо')
  await b.keyboard.press('Enter')
  assert.deepEqual(await fresh(b), ['Всем привет!'])
  await b.click('#dockChat')
  assert.equal(await open(b), false)
  assert.equal(await b.locator('#chatFeed .chat-text').count(), 0)
  await b.click('#dockMute')
  await unread(a, '1')
  await a.click('#dockChat')
  assert.deepEqual(await lines(a), ['Павел: Всем привет!', 'Аня: Привет, слышу хорошо'])
  assert.deepEqual(await fresh(a), ['Привет, слышу хорошо'])
  await a.click('#dockChat')
  ok('opening shows the history with what came in marked; the chat button works with the mouse; a clicked button does not steal Enter')

  // Text arrives as text, never as markup; the field caps a line at 500 characters.
  await c.keyboard.press('Enter')
  await c.keyboard.type('<b>жирный</b>')
  await c.keyboard.press('Enter')
  await c.keyboard.press('Escape')
  await unread(a, '1')
  await a.click('#dockChat')
  assert.equal(await a.evaluate(() => [...document.querySelectorAll('#chatFeed .chat-text')].at(-1).textContent), '<b>жирный</b>')
  assert.equal(await a.getAttribute('#chatInput', 'maxlength'), '500')
  ok('a line shows as plain text')

  // The mark on a new line fades out after a few seconds. A click elsewhere leaves the chat open,
  // and Enter then goes back into the field; the chat button closes it.
  assert.equal((await lines(a)).length, 3)
  await a.waitForFunction(() => getComputedStyle(document.querySelector('#chatFeed .chat-msg.is-new'), '::before').opacity === '1', null, { timeout: 3000 })
  await a.waitForFunction(() => getComputedStyle(document.querySelector('#chatFeed .chat-msg.is-new'), '::before').opacity === '0', null, { timeout: 9000 })
  await a.mouse.click(640, 300)
  assert.equal(await open(a), true)
  await a.keyboard.press('Enter')
  assert.equal(await a.evaluate(() => document.activeElement.id), 'chatInput')
  assert.equal(await open(a), true)
  await a.click('#dockChat')
  assert.equal(await open(a), false)
  await a.click('#dockChat')
  assert.deepEqual(await fresh(a), [])
  await a.click('#dockChat')
  ok('the new-line mark fades after a few seconds and is gone next time; a click elsewhere keeps the chat open')

  // Links become real links that open in the browser; text can be selected; a right click on a link
  // copies it; the copy button copies the whole block; lines in a block sit with no gap between.
  await c.keyboard.press('Enter')
  await c.keyboard.type('Смотри https://example.com/wiki/Foo_(bar). и www.mira.test/x, а это javascript:alert(1)')
  await c.keyboard.press('Enter')
  await c.keyboard.press('Escape')
  await unread(a, '1')
  await a.click('#dockChat')
  const last = '#chatFeed .chat-msg:last-child .chat-text:last-child'
  assert.deepEqual(
    await a.evaluate((s) => [...document.querySelectorAll(s)].map((n) => [n.textContent, n.getAttribute('href')]), last + ' a.chat-link'),
    [['https://example.com/wiki/Foo_(bar)', 'https://example.com/wiki/Foo_(bar)'], ['www.mira.test/x', 'https://www.mira.test/x']],
  )
  assert.equal(await a.textContent(last), 'Смотри https://example.com/wiki/Foo_(bar). и www.mira.test/x, а это javascript:alert(1)')
  await a.evaluate(() => {
    window.opened = []
    window.open = (u) => (window.opened.push(u), null)
    window.copied = []
    navigator.clipboard.writeText = async (t) => void window.copied.push(t)
  })
  await a.click(last + ' a.chat-link >> nth=0')
  assert.deepEqual(await a.evaluate(() => window.opened), ['https://example.com/wiki/Foo_(bar)'])
  assert.equal(await open(a), true)
  assert.equal(await a.$eval(last, (n) => getComputedStyle(n).userSelect), 'text')
  assert.deepEqual(
    await a.evaluate(() => [...document.querySelector('#chatFeed .chat-msg:last-child').querySelectorAll('.chat-text')].map((n) => Math.round(n.getBoundingClientRect().top))).then((t) => t.length),
    2,
  )
  assert.equal(
    await a.evaluate(() => {
      const [one, two] = document.querySelector('#chatFeed .chat-msg:last-child').querySelectorAll('.chat-text')
      return Math.round(two.getBoundingClientRect().top - one.getBoundingClientRect().bottom)
    }),
    0,
  )
  await a.click(last + ' a.chat-link >> nth=1', { button: 'right' })
  await a.waitForSelector(last + ' a.chat-link.is-copied')
  assert.equal(await open(a), true)
  await a.hover('#chatFeed .chat-msg:last-child .chat-bubble')
  await a.click('#chatFeed .chat-msg:last-child .chat-copy')
  await a.waitForSelector('#chatFeed .chat-msg:last-child .chat-copy.is-done')
  assert.deepEqual(await a.evaluate(() => window.copied), ['https://www.mira.test/x', '<b>жирный</b>\nСмотри https://example.com/wiki/Foo_(bar). и www.mira.test/x, а это javascript:alert(1)'])
  assert.equal(await a.evaluate(() => document.activeElement.id), 'chatInput')
  // A selection in the feed clears on a click off the message text.
  await a.evaluate((s) => {
    const range = document.createRange()
    range.selectNodeContents(document.querySelector(s))
    getSelection().removeAllRanges()
    getSelection().addRange(range)
  }, last)
  assert.notEqual(await a.evaluate(() => getSelection().toString()), '')
  await a.mouse.click(640, 300)
  assert.equal(await a.evaluate(() => getSelection().toString()), '')
  await a.click('#dockChat')
  ok('links open in the browser, only http(s) ones; text is selectable with no gaps inside a block; a right click copies a link; the copy button copies the block')

  // Test participants are local only: they chat on screen and nobody else receives it.
  await a.click('#addFake')
  await a.waitForFunction(() => !document.getElementById('chatBadge').hidden, null, { timeout: 20000 })
  await a.click('#dockChat')
  assert.equal((await lines(a)).some((l) => l.startsWith('Алиса')), true)
  await a.click('#dockChat')
  await b.click('#dockChat')
  assert.equal((await lines(b)).some((l) => l.startsWith('Алиса')), false)
  await b.click('#dockChat')
  ok('a test participant writes into the chat now and then, on this screen only')

  // Shift+Enter starts a new line in the field, which grows with it; Enter sends the message with
  // its line breaks, and it shows on two lines for everyone.
  await b.keyboard.press('Enter')
  const one = await b.$eval('#chatInput', (n) => n.offsetHeight)
  await b.keyboard.type('первая строка')
  await b.keyboard.press('Shift+Enter')
  await b.keyboard.type('вторая строка')
  assert.equal(await b.inputValue('#chatInput'), 'первая строка\nвторая строка')
  assert.ok((await b.$eval('#chatInput', (n) => n.offsetHeight)) > one * 1.5, 'the field grows')
  await b.keyboard.press('Enter')
  assert.equal(await b.inputValue('#chatInput'), '')
  assert.equal(await b.$eval('#chatInput', (n) => n.offsetHeight), one)
  await b.keyboard.press('Escape')
  await c.waitForFunction(() => !document.getElementById('chatBadge').hidden, null, { timeout: 10000 })
  await c.click('#dockChat')
  const shown = await c.evaluate(() => {
    const p = [...document.querySelectorAll('#chatFeed .chat-text')].at(-1)
    return [p.textContent, Math.round(p.getBoundingClientRect().height / parseFloat(getComputedStyle(p).lineHeight))]
  })
  assert.deepEqual(shown, ['первая строка\nвторая строка', 2])
  await c.click('#dockChat')
  ok('Shift+Enter starts a new line and the field grows; the message keeps its line breaks')

  // After leaving a call and starting another, the field opens one line tall with its hint.
  await c.click('#leaveRoom')
  await h.create(c)
  await c.click('#dockChat')
  assert.equal(await c.$eval('#chatInput', (n) => n.offsetHeight), one)
  assert.equal(await c.evaluate(() => document.activeElement.id), 'chatInput')
  await c.click('#dockChat')
  ok('the field is usable right away in the next call')

  // Enter on the owner's room title still renames the room rather than opening the chat.
  await a.locator('#callTitle').press('Enter')
  await a.locator('#renameName').waitFor()
  assert.equal(await open(a), false)
  await a.locator('#renameName').press('Escape')
  ok('Enter on the room title renames it; the chat stays closed')

  // The room keeps its last messages: someone who comes in later gets what was said before, also
  // from people who have since left, without the test participants' lines that never left a screen.
  const d = await h.client('Дима')
  await h.joinRoom(d, link)
  await d.waitForFunction(() => !document.getElementById('chatBadge').hidden, null, { timeout: 20000 })
  await d.click('#dockChat')
  const said = ['Павел: Всем привет!', 'Аня: Привет, слышу хорошо', 'Ника: <b>жирный</b>']
  const heard = await lines(d)
  for (const l of said) assert.ok(heard.includes(l), l)
  assert.equal(heard.some((l) => l.startsWith('Алиса')), false)
  await d.click('#dockChat')
  ok('someone who comes in later gets the earlier messages, also from people who left')

  // Everyone leaves; the owner comes back to the empty room and the messages are still there.
  for (const p of [b, d, a]) await p.click('#leaveRoom')
  await a.click('.room-link')
  await a.waitForSelector('#call:visible')
  await a.waitForFunction(() => {
    document.getElementById('dockChat').click()
    return document.getElementById('chat').classList.contains('open')
  }, null, { timeout: 15000, polling: 500 })
  const kept = await lines(a)
  for (const l of said) assert.ok(kept.includes(l), l)
  assert.equal(await a.isVisible('#chatBadge'), false)
  await a.click('#dockChat')
  ok('the messages stay on each computer after everyone leaves')

  // Test participants belong to developer mode: hidden by default, five clicks on the version at
  // the foot of the settings switch it on and off, and it is remembered.
  const e = await h.client('Ева', { dev: false })
  await h.create(e)
  assert.equal(await e.isVisible('#addFake'), false)
  await e.click('#settingsNav')
  assert.match(await e.textContent('#appVersion'), /^Mira \d+\.\d+\.\d+$/)
  assert.equal(await e.isVisible('#networkSettings'), false)
  for (let i = 0; i < 5; i++) await e.click('#appVersion')
  assert.equal(await e.textContent('#appVersion'), 'Режим разработчика включён')
  assert.equal(await e.evaluate(() => JSON.parse(localStorage.getItem('preferences')).dev), true)
  assert.equal(await e.isVisible('#networkSettings'), true)
  await e.keyboard.press('Escape')
  assert.equal(await e.isVisible('#addFake'), true)
  await e.click('#settingsNav')
  for (let i = 0; i < 5; i++) await e.click('#appVersion')
  assert.equal(await e.textContent('#appVersion'), 'Режим разработчика выключен')
  assert.equal(await e.isVisible('#networkSettings'), false)
  await e.keyboard.press('Escape')
  assert.equal(await e.isVisible('#addFake'), false)
  ok('test participants and network settings show only in developer mode, switched by five clicks on the version')

  assert.deepEqual(h.errors, [])
  ok('no unhandled browser errors')
  await result('chat', checks)
} finally {
  await h.close()
}
