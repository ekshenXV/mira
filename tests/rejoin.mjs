import assert from 'node:assert/strict'
import { setup, media, stats, delay, result } from './harness.mjs'

const h = await setup(),
  report = { checks: [] }
const ok = (text) => {
  report.checks.push(text)
  console.log(text)
}
const made = (p) => p.evaluate(() => window.observed.length)
const chain = (p) =>
  p.evaluate(() => {
    const key = Object.keys(localStorage).find((k) => k.startsWith('room-'))
    return JSON.parse(localStorage.getItem(key)).current.chain.length
  })
const card = (p, name) => p.locator('.member').filter({ has: p.locator('strong', { hasText: name }) })
async function reopen(p) {
  await p.reload()
  await p.waitForSelector('body[data-ready=yes]')
}
try {
  const a = await h.client('Владелец А'),
    b = await h.client('Гость Б'),
    c = await h.client('Гость В')
  await b.addInitScript(() => {
    const Base = window.Audio
    window.players = []
    window.Audio = class extends Base {
      constructor(...args) {
        super(...args)
        window.players.push(this)
      }
    }
  })
  await reopen(b)
  const invite = await h.create(a)
  await h.joinRoom(b, invite)
  await h.joinRoom(c, invite)
  for (const p of [a, b, c]) await media(p, 2)

  // A crash leaves no farewell. The returning owner readmits the guests one by one.
  const before = [await made(b), await made(c)]
  await reopen(a)
  await delay(2000)
  await a.click('.room-link')
  await media(a, 2)
  await delay(23000)
  for (const p of [a, b, c]) await media(p, 2)
  assert.deepEqual([await made(b), await made(c)], before.map((n) => n + 1))
  ok('guests keep their own media session while a restarted owner readmits them')

  await card(b, 'Гость В').locator('summary').click()
  await card(b, 'Гость В').locator('input[type=range]').evaluate((range) => {
    range.value = '20'
    range.dispatchEvent(new Event('input'))
  })
  await reopen(c)
  await c.click('.room-link')
  for (const p of [a, b, c]) await media(p, 2)
  const loud = await b.evaluate(() => window.players.filter((p) => p.srcObject).map((p) => p.volume))
  assert.deepEqual(loud.sort(), [0.2, 1])
  ok('a participant volume survives their reconnection')

  for (let i = 0; i < 2; i++) {
    await a.click('.room-link[aria-pressed=true]')
    await a.waitForSelector('body[data-screen=lobby]')
    await media(b, 1)
    await a.click('.room-link')
    for (const p of [a, b, c]) await media(p, 2)
  }
  assert.equal(await chain(b), 0)
  ok('leaving and returning keeps ownership and uses no delegation')

  await card(a, 'Гость В').locator('summary').click()
  assert.equal(await card(a, 'Гость В').locator('.member-options button').count(), 0)
  await card(a, 'Гость В').locator('summary').click()
  ok('the member menu holds only the volume')

  const late = await h.client('Часы')
  await late.addInitScript(() => {
    const real = Date.now.bind(Date)
    Date.now = () => real() + 300000
  })
  await reopen(late)
  const link = await (async () => {
    await a.click('#roomCode')
    await a.locator('#roomCode[data-copied]').waitFor()
    return a.evaluate(() => navigator.clipboard.readText())
  })()
  const connectedBefore = (await stats(a)).length
  await h.joinRoom(late, link)
  await late.locator('#alert').filter({ hasText: 'Часы на компьютерах' }).waitFor({ timeout: 40000 })
  assert.equal((await stats(a)).length, connectedBefore)
  ok('a wrong clock is reported')
  assert.deepEqual(h.errors, [])
  report.pass = true
} catch (e) {
  report.pass = false
  report.error = e.message
  console.error(e)
  process.exitCode = 1
} finally {
  await h.close()
  await result('rejoin', report)
}
