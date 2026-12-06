import assert from 'node:assert/strict'
import { once } from 'node:events'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { resolve } from 'node:path'
import { mkdir } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { nativeClient, closeNative } from './webview.mjs'
import { copyRoomLink, renameRoom, result, savedInvitation, version } from './harness.mjs'

const runs = [],
  checks = []
const exe = resolve('dist/Mira-' + version + '-win-x64-portable.exe')
const launch = (profile) => nativeClient(runs, '', { exe, profile, configure: !profile, tone: true })
const account = userInfo().username.split('\\').pop().split('@')[0].replace(/[\p{Cc}\p{Cf}]/gu,'')
  .trim().slice(0,32).replace(/[\uD800-\uDBFF]$/u,'').trimEnd() || 'Участник'
let roomTitle = 'После работы'
const savedRoom = page => page.locator('.room-link').filter({ hasText: roomTitle })
async function checkLobby(page) {
  await page.waitForSelector('body[data-screen=lobby][data-ready=yes]')
  // A closing sheet slides away for a moment; wait until nothing but the lobby is visible.
  await page.waitForFunction(() => ![...document.querySelectorAll('main > :not(#lobby)')]
    .some(node => node.checkVisibility({ visibilityProperty: true })))
  await page.locator('#lobby #startCreate').waitFor()
  assert.equal(await page.locator('.room-link[aria-pressed=true]').count(), 0)
  assert.equal(await page.locator('#roomList button:not(.room-link), #leave, #preview').count(), 0)
  assert.equal(await page.evaluate(() => getComputedStyle(document.body).backgroundColor), 'rgb(11, 12, 16)')
  assert.equal(await page.textContent('#profileName'), account)
  // The lobby greets on one line each, and its field takes only an invitation code.
  assert.equal(await page.textContent('#lobby h1'), 'Добро пожаловать в Mira')
  for (const line of ['#lobby h1', '#lobby .lobby-lead'])
    assert.ok(await page.locator(line).evaluate(n => n.getClientRects().length === 1 && n.scrollWidth <= n.clientWidth))
  await page.fill('#quickInvite', 'abcd efgh 23')
  assert.equal(await page.inputValue('#quickInvite'), 'ABCD-EFGH-23')
  // The code shows in three groups of four places; only a whole code starts the search.
  assert.deepEqual(
    await page.$$eval('#codeSlots .code-group', (gs) => gs.map((g) => g.textContent)),
    ['ABCD', 'EFGH', '23'],
  )
  assert.equal(await page.isVisible('#joining'), false)
  // A click puts the caret on any place: typing replaces that character, Backspace takes the one before.
  const place = await page.locator('#codeSlots .code-slot').nth(5).boundingBox()
  await page.mouse.click(place.x + place.width / 2, place.y + place.height / 2)
  await page.keyboard.type('x')
  assert.equal(await page.inputValue('#quickInvite'), 'ABCD-EXGH-23')
  await page.keyboard.press('Backspace')
  assert.equal(await page.inputValue('#quickInvite'), 'ABCD-EGH2-3')
  await page.fill('#quickInvite', '')
}
async function stop(page) {
  const proc = runs.find((r) => r.page === page).child
  const ended = once(proc, 'exit', { signal: AbortSignal.timeout(15000) })
  await promisify(execFile)('python', ['tests/close_window.py', String(proc.pid), 'quit'], {
    windowsHide: true,
  })
  await ended
}
async function media(page, n) {
  await page.waitForSelector('#call:visible')
  await page.keyboard.press('Control+Alt+D')
  await page.waitForFunction(
    (n) =>
      [...document.querySelectorAll('[data-route=Direct][data-codec="audio/opus"]')].filter(
        (d) => Number(d.dataset.received) > 25,
      ).length === n,
    n,
    { timeout: 45000 },
  )
  await page.keyboard.press('Escape')
}
async function join(page, code) {
  if (!(await page.locator('#lobby').isVisible())) await page.click('#homeNav')
  // The last character of the code starts the search by itself.
  await page.fill('#quickInvite', code.toLowerCase().replaceAll('-', ' '))
}
function ok(text) {
  checks.push(text)
  console.log(text)
}
async function checkIconLayout(page, screenshot = false) {
  const session = await page.context().newCDPSession(page)
  try {
    for (const [width, height, deviceScaleFactor] of [[1260, 800, 1], [1060, 740, 1], [680, 540, 1.25], [490, 560, 1.5]]) {
      await session.send('Emulation.setDeviceMetricsOverride', {width, height, deviceScaleFactor, mobile: false})
      const errors = await page.evaluate(async () => {
        // The orbit glides to its new layout after a resize; measure where it settles.
        for (let i = 0; i < 3; i++) await new Promise(r => requestAnimationFrame(r))
        await Promise.all(document.getAnimations().filter(a => a instanceof CSSTransition).map(a => a.finished.catch(() => {})))
        const errors = []
        function centered(outer, first, last = first, horizontal = true) {
          const a = outer.getBoundingClientRect(), b = first.getBoundingClientRect(), c = last.getBoundingClientRect()
          const dx = (b.left + c.right - a.left - a.right) / 2
          const dy = (Math.min(b.top, c.top) + Math.max(b.bottom, c.bottom) - a.top - a.bottom) / 2
          if (!a.width || !b.width || Math.abs(dy) > 1 || (horizontal && Math.abs(dx) > 1))
            errors.push({control: outer.id || outer.className || outer.tagName, dx, dy})
        }
        for (const icon of document.querySelectorAll('.plus-mark, .menu-dots, .audio-icon, .room-glyph svg')) {
          // The call-bar mic carries its level bars, and «Завершить» its word, beside the icon.
          const labelled = icon.parentElement.matches('.split-main, .dock-leave')
          if (icon.getBoundingClientRect().width)
            labelled && icon.parentElement.matches('.dock-leave') && icon.nextElementSibling?.getBoundingClientRect().width
              ? centered(icon.parentElement, icon, icon.nextElementSibling)
              : centered(icon.parentElement, icon, icon, !labelled)
        }
        for (const mark of document.querySelectorAll('.logo')) {
          if (!mark.clientWidth) continue
          centered(mark, mark.firstElementChild, mark.lastElementChild)
          for (const bar of mark.children) centered(mark, bar, bar, false)
        }
        for (const icon of document.querySelectorAll('.nav i, .arrow-mark')) {
          if (icon.getBoundingClientRect().width) centered(icon.parentElement, icon, icon, false)
        }
        const title = document.querySelector('#callTitle').getBoundingClientRect()
        const actions = document.querySelector('.room-actions').getBoundingClientRect()
        if (actions.left < title.right || Math.abs(title.top - actions.top) > 1)
          errors.push('title and actions row')
        const titleText = document.querySelector('#callName').getBoundingClientRect()
        if (Math.abs((titleText.top + titleText.bottom - actions.top - actions.bottom) / 2) > 1)
          errors.push('title and actions centers')
        for (const group of document.querySelectorAll('.side-members')) {
          const entry = group.parentElement, room = group.previousElementSibling
          const stack = group.getBoundingClientRect(), tab = room.getBoundingClientRect()
          if (!stack.width) continue
          if (!entry.matches('.room-entry') || !room.matches('.room-link[aria-pressed=true]') ||
              stack.left < tab.right - 1 || Math.abs((stack.top + stack.bottom - tab.top - tab.bottom) / 2) > 1)
            errors.push('participant stack sits inside the open room tab')
        }
        const bar = document.querySelector('.topbar').getBoundingClientRect()
        for (const node of document.querySelectorAll('.topbar .brand, .room-strip, .topbar-tools')) {
          const box = node.getBoundingClientRect()
          if (box.top < bar.top || box.bottom > bar.bottom || box.right > innerWidth) errors.push('top bar overflow')
        }
        const stage = document.querySelector('#stage').getBoundingClientRect()
        const tiles = [...document.querySelectorAll('.member')].map(m => m.querySelector('.avatar').getBoundingClientRect())
        for (const [i, a] of tiles.entries()) {
          if (a.left < stage.left - 1 || a.right > stage.right + 1 || a.top < stage.top - 1 || a.bottom > stage.bottom + 1)
            errors.push('participant outside the stage')
          for (const b of tiles.slice(i + 1))
            if (a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom) errors.push('participants overlap')
        }
        const meets = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom
        for (const group of document.querySelectorAll('.member-audio, .profile-controls')) {
          const box = group.getBoundingClientRect()
          if (!box.width) continue
          const identity = group.parentElement.querySelector(':scope > .identity, :scope > .profile .profile-identity, :scope > .side-member-name')
          if (identity && identity.getBoundingClientRect().width && meets(identity.getBoundingClientRect(), box))
            errors.push('audio controls overlap the name')
        }
        return errors
      })
      assert.deepEqual(errors, [], 'icon alignment at ' + width + ' × ' + height)
      if (screenshot) await page.screenshot({path: 'tests/results/audio-panel-' + width + '.png', scale: 'css'})
    }
  } finally {
    await session.send('Emulation.clearDeviceMetricsOverride')
    await session.detach()
  }
}
try {
  let a = await launch(), b = await launch(), c = await launch()
  const profiles = runs.map((r) => r.profile)
  await checkLobby(a)
  // The plus creates a room at once: no dialog, a numbered name, straight into the call.
  await a.click('#addRoom')
  await a.waitForSelector('#call:visible')
  assert.equal(await a.locator('dialog').count(), 0)
  assert.equal(await a.textContent('#callName'), 'Комната 1')
  await renameRoom(a, roomTitle)
  await a.emulateMedia({ reducedMotion: 'no-preference' })
  await a.locator('.code-done').evaluate(face => {
    const opacities = []
    face.addEventListener('transitionend', event => {
      if (event.propertyName !== 'opacity') return
      opacities.push(getComputedStyle(face).opacity)
      face.dataset.opacityTransitions = opacities.join(',')
    })
  })
  const link = await copyRoomLink(a)
  const code = (await savedInvitation(a)).code
  assert.match(code, /^[2-9A-HJ-NP-Z]{12}$/)
  assert.equal(link, code.match(/.{4}/g).join('-'))
  assert.equal(await a.innerText('#roomCodeText'), link)
  assert.equal(await a.locator('#renameRoom, #shareRoom, #copyFeedback, .toast').count(), 0)
  assert.equal(await a.locator('#callStatus').isVisible(), false)
  assert.equal(await a.locator('#call .eyebrow, #admin, #inviteBox, .stage-title, #count, #outInvite').count(), 0)
  const title = await a.locator('#callTitle').boundingBox()
  const actions = await a.locator('.room-actions').boundingBox()
  assert.ok(actions.x >= title.x + title.width)
  assert.ok(Math.abs(title.y - actions.y) < 1)
  assert.ok(Math.abs(title.height - actions.height) < 1)
  await a.locator('.code-done[data-opacity-transitions="1,0"]').waitFor()
  ok('the code beside the title copies on click and the chip itself flips to «Скопировано» and back')
  ok('one click on the plus creates «Комната 1» and enters it without any dialog')
  await join(b, link)
  await media(b, 1)
  await a.click('#deaf')
  await join(c, code)
  for (const p of [a, b, c]) await media(p, 2)
  assert.equal(await a.locator('.side-member').count(), 3)
  assert.deepEqual(await a.locator('.member .identity strong').allTextContents(), Array(3).fill(account))
  assert.equal(await a.locator('.member.is-self, .side-member.is-self').count(), 2)
  assert.equal(await a.locator('.is-self .level-track').count(), 0)
  assert.equal(await a.locator('.member:not(.is-self) .level-track').count(), 2)
  assert.equal(await a.locator('.side-member .level-track').count(), 0)
  assert.equal(await a.locator('#call #mute, #call #deaf, #sideStatus').count(), 0)
  await c.locator('.member:not(.is-self) .voice-badge.deaf:visible').waitFor()
  await c.locator('.side-member:not(.is-self) .voice-badge.deaf:visible').waitFor()
  await a.waitForFunction(() =>
    [...document.querySelectorAll('.side-member:not(.is-self) .mini-avatar')].some(
      avatar => getComputedStyle(avatar, '::after').opacity === '1',
    ),
  )
  async function ownSpeaking(active) {
    await a.waitForFunction(active => {
      const tile = document.querySelector('.member.is-self')
      const line = document.querySelector('.side-member.is-self')
      const avatar = line.querySelector('.mini-avatar')
      return tile.classList.contains('speaking') === active &&
        line.classList.contains('speaking') === active &&
        getComputedStyle(avatar, '::after').opacity === (active ? '1' : '0')
    }, active)
  }
  await ownSpeaking(true)
  await mkdir('tests/results', { recursive: true })
  await a.screenshot({ path: 'tests/results/rooms-call.png' })
  await a.click('#mute')
  await ownSpeaking(false)
  for (const kind of ['muted', 'deaf']) {
    for (const selector of ['.member', '.side-member']) {
      await a.locator(selector + '.is-self .voice-badge.' + kind).waitFor()
      await b.locator(selector + ':not(.is-self) .voice-badge.' + kind + ':visible').waitFor()
    }
  }
  await checkIconLayout(a, true)
  await a.locator('#mute').press('Space')
  await a.click('#deaf')
  await b.locator('.voice-badge:visible').first().waitFor({ state: 'hidden' })
  await ownSpeaking(true)
  ok('profile audio buttons, active indicators and an existing deafen state on a new peer')
  ok('own avatar and card light up on speech and clear on mute, with level bars on peers only')
  await checkIconLayout(a)
  ok('top bar with room tabs, orbit stage, aligned header and centered icons at four window sizes and display scales')
  // The logo goes home without leaving: the room keeps going and its tab stays lit.
  await a.click('#homeNav')
  await a.waitForSelector('#lobby:visible')
  assert.equal(await a.locator('#call').isVisible(), false)
  assert.equal(await a.locator('.room-link[aria-pressed=true]').count(), 1)
  await a.waitForTimeout(1500)
  assert.equal(await b.locator('.side-member').count(), 3)
  // A code that leads nowhere is searched for and can be stopped with Escape, still in the call.
  await a.fill('#quickInvite', '2222-2222-2222')
  await a.locator('#quickInvite').press('Enter')
  await a.locator('#joining').waitFor()
  await a.locator('#quickInvite').press('Escape')
  await a.locator('#joining').waitFor({ state: 'hidden' })
  assert.equal(await a.locator('.room-link[aria-pressed=true]').count(), 1)
  // Its tab brings the call back to the front.
  await savedRoom(a).click()
  await a.waitForSelector('#call:visible')
  assert.equal(await a.textContent('#callName'), roomTitle)
  assert.equal(await a.locator('.side-member').count(), 3)
  ok('the logo opens home while the call continues; the room tab brings it back')
  ok('invitation code with two-way Opus on three EXEs')
  assert.equal(await b.locator('#callTitle[data-editable]').count(), 0)
  await b.click('#callTitle')
  assert.equal(await b.locator('#renameName').isVisible(), false)
  await a.click('#callTitle')
  await a.locator('#renameName').waitFor()
  assert.equal(await a.locator('dialog[open]').count(), 0)
  assert.equal(await a.inputValue('#renameName'), roomTitle)
  assert.deepEqual(await a.locator('#renameName').evaluate(el => [el.selectionStart, el.selectionEnd]), [0, roomTitle.length])
  await a.fill('#renameName', ' ')
  await a.locator('#renameName').press('Enter')
  await a.locator('#renameError').waitFor()
  await a.fill('#renameName', 'Проверка названия')
  await a.locator('#renameName').press('Enter')
  await b.locator('#callName').filter({ hasText: 'Проверка названия' }).waitFor()
  await a.click('#callTitle')
  await a.fill('#renameName', 'Отменённое название')
  await a.locator('#renameName').press('Escape')
  assert.equal(await a.textContent('#callName'), 'Проверка названия')
  await a.locator('#callTitle').press('Enter')
  roomTitle = 'Вечерняя студия'
  await a.fill('#renameName', '  ' + roomTitle + '  ')
  await a.locator('.member.is-self .avatar').click()
  for (const p of [a, b, c]) {
    await p.locator('#callName').filter({hasText: roomTitle}).waitFor()
    await savedRoom(p).waitFor()
    assert.equal((await savedInvitation(p)).code, code)
  }
  ok('inline renaming saves on Enter and blur, Escape cancels, and all three devices receive the title')
  for (const p of [b, c]) {
    if (p === c) {
      await p.click('#settingsNav')
      await p.keyboard.press('Escape')
    }
    if (p === b) await p.click('#leaveRoom')
    else await savedRoom(p).click()
    await checkLobby(p)
    // State written by earlier releases must not select or join a room on launch.
    await savedRoom(p).evaluate(button => localStorage.setItem('selected-room',button.dataset.room))
    await stop(p)
  }
  await a.waitForFunction(() => document.querySelectorAll('.side-member').length === 1)
  await stop(a)
  b = await launch(profiles[1])
  c = await launch(profiles[2])
  for (const p of [b, c]) {
    await checkLobby(p)
    assert.equal(await p.locator('.room-link').count(), 1)
  }
  await c.addInitScript(() => {
    const devices = navigator.mediaDevices, capture = devices.getUserMedia.bind(devices)
    window.captureCount = 0
    devices.getUserMedia = (...args) => { window.captureCount++; return capture(...args) }
  })
  await c.reload()
  await checkLobby(c)
  await savedRoom(b).click()
  await b.waitForSelector('.room-link[aria-pressed=true]')
  for (const p of [b, c]) {
    const entry = savedRoom(p)
    assert.equal(await entry.locator('.room-label').innerText(), roomTitle)
    assert.deepEqual(await entry.locator(':scope > *').evaluateAll(nodes => nodes.map(node => node.className)), ['room-glyph', 'room-name'])
    assert.equal(await entry.getAttribute('aria-pressed'), String(p === b))
  }
  assert.equal(await c.evaluate(() => window.captureCount), 0)
  await c.screenshot({ path: 'tests/results/rooms-lobby.png' })
  await savedRoom(c).click()
  for (const p of [b, c]) {
    await media(p, 1)
    assert.equal((await savedInvitation(p)).code, code)
  }
  assert.equal(await c.evaluate(() => window.captureCount), 1)
  ok(
    'two previously admitted guests restarted, saw only room names and called without the owner',
  )
  a = await launch(profiles[0])
  await checkLobby(a)
  await savedRoom(a).click()
  for (const p of [a, b, c]) {
    await media(p, 2)
    assert.equal((await savedInvitation(p)).code, code)
  }
  ok('owner returned, all three connected again and kept the same code')
  await savedRoom(a).click()
  await checkLobby(a)
  await a.click('#startCreate')
  await a.waitForSelector('#call:visible')
  assert.equal(await a.textContent('#callName'), 'Комната 1')
  assert.equal(await a.locator('.room-link').count(), 2)
  await savedRoom(a).click()
  await a.locator('#callTitle').filter({hasText: roomTitle}).waitFor()
  await media(a,2)
  assert.equal(await a.getByRole('list', { name: 'Участники комнаты «' + roomTitle + '»' }).getByRole('listitem').count(), 3)
  assert.equal(await a.locator('.room-link[aria-pressed=false] + .side-members').count(), 0)
  await a.screenshot({path: 'tests/results/room-list.png', animations: 'disabled'})
  ok('single click switches between saved rooms; startup stays empty and microphone capture follows entry')
  await savedRoom(a).click()
  await checkLobby(a)
  assert.equal(await a.locator('.room-link').count(), 2)
  await savedRoom(a).press('Enter')
  await media(a, 2)
  assert.equal((await savedInvitation(a)).code, code)
  ok('click again to disconnect, then rejoin the same room by keyboard with its original code')
  // A right click offers to remove a room from this computer's list.
  const spare = a.locator('.room-link').filter({ hasText: 'Комната 1' })
  await spare.click({ button: 'right' })
  await a.locator('#roomMenu.is-open').waitFor()
  await a.keyboard.press('Escape')
  await a.locator('#roomMenu').waitFor({ state: 'hidden' })
  await spare.click({ button: 'right' })
  await a.click('#removeRoom')
  await spare.waitFor({ state: 'detached' })
  assert.equal(await a.locator('.room-link').count(), 1)
  assert.equal(await a.locator('.room-link[aria-pressed=true]').count(), 1)
  ok('a right click removes a room from the list without touching the open call')
  await result('rooms', { pass: true, checks })
} catch (e) {
  for (const r of runs)
    if (r.page && !r.page.isClosed())
      console.error(
        await r.page
          .locator('#alert,#callStatus,#summary,#roomNotice')
          .allTextContents()
          .catch(() => []),
      )
  console.error(e)
  await result('rooms', { pass: false, checks, error: e.message })
  process.exitCode = 1
} finally {
  await closeNative(runs)
}
