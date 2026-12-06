import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { closeNative, nativeClient, settingsSaved } from './webview.mjs'

const version = process.argv[2]
assert.match(version ?? '', /^\d+\.\d+\.\d+$/)
const runs = []
try {
  const exe = resolve('dist/Mira-' + version + '-win-x64-portable.exe')
  const page = await nativeClient(runs, '', { exe, configure: false, tone: true })
  const { stdout } = await promisify(execFile)('python', ['tests/window_bounds.py', String(runs[0].child.pid)], {
    windowsHide: true,
  })
  console.log(stdout.trim())
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await page.evaluate(() => {
    navigator.mediaDevices.enumerateDevices = async () => [
      { kind: 'audioinput', deviceId: 'desk', label: 'Настольный микрофон' },
      { kind: 'audioinput', deviceId: 'meeting', label: 'Микрофон гарнитуры с очень длинным названием USB Audio Device' },
      { kind: 'audiooutput', deviceId: 'headphones', label: 'Наушники' },
    ]
  })
  await page.click('#settingsNav')
  const input = page.locator('#input')
  const output = page.locator('#output')
  const wallpaper = page.locator('.wallpaper')
  const wallpaperFilter = () => wallpaper.evaluate(el => getComputedStyle(el, '::before').filter)
  await input.locator('option[value=meeting]').waitFor({ state: 'attached' })
  assert.equal(await input.evaluate(el => getComputedStyle(el).appearance), 'base-select')
  assert.equal(await page.getByRole('combobox', { name: 'Микрофон', exact: true }).count(), 1)
  assert.equal(await page.getByRole('combobox', { name: 'Вывод звука', exact: true }).count(), 1)
  // No save button, no close button, no diagnostics button, no push-to-talk.
  assert.equal(await page.locator('#saveSettings, #settings [data-close-sheet], #diagNav, #ptt, #pttKey, #pttButton').count(), 0)
  assert.equal(await page.locator('#themeSettings input[type=range]').count(), 0)
  assert.equal(await wallpaperFilter(), 'blur(10px)')

  await mkdir('tests/results', { recursive: true })
  for (const select of [input, output]) {
    const id = await select.getAttribute('id')
    await select.click()
    await page.waitForFunction(id => {
      const el = document.getElementById(id)
      return el.matches(':open') && getComputedStyle(el, '::picker(select)').opacity === '1'
    }, id)
    assert.ok(await select.evaluate(el => {
      const options = [...el.options]
      const selected = el.selectedOptions[0]
      return getComputedStyle(selected, '::checkmark').display === 'none' &&
        options.filter(option => option !== selected).every(option =>
          getComputedStyle(option).backgroundColor !== getComputedStyle(selected).backgroundColor,
        ) &&
        options.slice(1).every((option, i) =>
          option.getBoundingClientRect().top - options[i].getBoundingClientRect().bottom >= 3.5,
        )
    }))
    await page.screenshot({ path: 'tests/results/settings-picker-' + id + '.png' })
    await page.keyboard.press('Escape')
    await page.waitForFunction(id => !document.getElementById(id).matches(':open'), id)
    assert.equal(await select.evaluate(el => document.activeElement === el), true)
  }
  const testMic = page.locator('#testMic')
  await testMic.click()
  await page.waitForFunction(() => document.querySelector('#meter').value > 0)
  assert.doesNotMatch(await page.locator('.mic-tile').innerText(), /%/)
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.mic-tile.is-testing .ring-level')).opacity === '1')
  // Recording counts down from five seconds; a click ends it early and plays it back.
  assert.match(await page.textContent('#testMicLabel'), /^Остановить запись · [1-5]$/)
  await page.waitForTimeout(800)
  await testMic.click()
  await page.locator('.mic-tile.is-playing').waitFor()
  assert.equal(await page.textContent('#testMicLabel'), 'Остановить прослушивание')
  assert.deepEqual(await page.evaluate(() => { const m = document.querySelector('#micMonitor'); return [m.src.startsWith('blob:'), m.paused, m.volume] }), [true, false, Number(await page.inputValue('#volume')) / 100])
  // Playback ends by itself and the test returns to its start.
  await page.locator('.mic-tile:not(.is-playing):not(.is-testing)').waitFor({ timeout: 8000 })
  assert.equal(await page.textContent('#testMicLabel'), 'Проверить микрофон')
  // Without a click the recording stops itself after five seconds; a click stops the playback.
  await testMic.click()
  await page.locator('.mic-tile.is-testing').waitFor()
  await page.locator('.mic-tile.is-playing').waitFor({ timeout: 8000 })
  await testMic.click()
  await page.locator('.mic-tile:not(.is-playing):not(.is-testing)').waitFor()
  assert.equal(await page.evaluate(() => document.querySelector('#micMonitor').getAttribute('src')), null)
  assert.equal(await page.locator('#meter').evaluate(el => el.value), 0)

  await input.press('Space')
  await page.locator('#input option[value=meeting]').click()
  assert.equal(await input.inputValue(), 'meeting')
  await output.press('Space')
  await page.locator('#output option[value=headphones]').click()
  assert.equal(await output.inputValue(), 'headphones')

  const volume = page.locator('#volume')
  await volume.press('Home')
  await volume.press('ArrowRight')
  assert.equal(await page.textContent('#volumeReadout'), '1%')
  assert.equal(await volume.evaluate(el => el.style.getPropertyValue('--range-progress')), '1%')
  await volume.press('ArrowRight')
  await page.locator('#ns').press('Space')
  await settingsSaved(page)
  assert.equal(await page.locator('#settings').isVisible(), true)
  assert.equal(await page.locator('#settingsSaveStatus').isVisible(), false)
  // A click outside closes the sheet; the changes are already saved.
  await page.mouse.click(20, 400)
  await page.waitForSelector('#settings[hidden]', { state: 'attached' })
  await page.click('#settingsNav')
  assert.equal(await volume.inputValue(), '2')
  // The dimming covers the whole window, top bar included.
  assert.deepEqual(await page.locator('#scrim').evaluate(el => { const r = el.getBoundingClientRect(); return [r.top, r.left, r.width === innerWidth, r.height === innerHeight] }), [0, 0, true, true])

  // Settings dim everything, so the audio buttons are used after closing them.
  await page.mouse.click(20, 400)
  await page.waitForSelector('#settings[hidden]', { state: 'attached' })
  for (const id of ['mute', 'deaf']) {
    const button = page.locator('#' + id)
    await button.click()
    assert.equal(await button.getAttribute('aria-pressed'), 'true')
    await page.waitForFunction(id => {
      const style = getComputedStyle(document.querySelector('#' + id + ' .audio-off'))
      return style.visibility === 'visible' && style.opacity === '1'
    }, id)
    const flicker = await button.evaluate(async el => {
      const slash = el.querySelector('.audio-off')
      el.click()
      for (let frame = 0; frame < 14; frame++) {
        await new Promise(resolve => requestAnimationFrame(resolve))
        const style = getComputedStyle(slash)
        if (style.visibility === 'visible' && Number(style.opacity) > 0) return true
      }
      return false
    })
    assert.equal(flicker, false)
    assert.equal(await button.getAttribute('aria-pressed'), 'false')
  }

  await page.click('#settingsNav')
  await page.locator('#settings').waitFor()
  const session = await page.context().newCDPSession(page)
  for (const [width, height, deviceScaleFactor] of [[1260, 800, 1], [1060, 740, 1], [680, 650, 1.25], [490, 600, 1.5]]) {
    await session.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor, mobile: false })
    await page.evaluate(() => { window.scrollTo(0, 0); document.activeElement?.blur() })
    await page.evaluate(() => Promise.all(document.getAnimations().filter(a => a.effect?.getTiming().iterations !== Infinity).map(a => a.finished.catch(() => {}))))
    assert.ok(await page.evaluate(() => {
      const rect = selector => document.querySelector(selector).getBoundingClientRect()
      const center = box => (box.top + box.bottom) / 2
      const out = rect('.out-tile'), stack = rect('.toggle-stack'), mic = rect('.mic-tile')
      const sideBySide = out.right <= stack.left
      const layout = sideBySide
        ? Math.abs(out.top - stack.top) < 1 && Math.abs(out.bottom - stack.bottom) < 1
        : stack.top >= out.bottom
      const switches = [...document.querySelectorAll('.toggle-tile')].every(tile => {
        const icon = tile.querySelector('.tile-icon').getBoundingClientRect(), box = tile.querySelector('input').getBoundingClientRect()
        return Math.abs(center(icon) - center(box)) < 1
      })
      const rows = [...document.querySelectorAll('.tile-row')].every(row =>
        [...row.querySelectorAll('input, output, .row-icon, label:not(.sr-only)')].every(el => Math.abs(center(el.getBoundingClientRect()) - center(row.getBoundingClientRect())) < 1.5))
      const wrapped = [...document.querySelectorAll('#settings .tile-cap, #settings .toggle-text b, #settings output, #settings .tile-row label:not(.sr-only), #testMic')]
        .some(el => el.getClientRects().length > 1 || el.scrollWidth > el.clientWidth + 1)
      return layout && switches && rows && !wrapped && mic.width === rect('#themeSettings').width &&
        document.documentElement.scrollWidth <= innerWidth
    }), 'audio controls line up at ' + width + ' px')
    await page.screenshot({ path: 'tests/results/settings-' + width + '.png', scale: 'css' })
  }
  // Network settings are hidden until developer mode: five clicks on the version line.
  assert.equal(await page.locator('#networkSettings').isVisible(), false)
  for (let i = 0; i < 5; i++) await page.click('#appVersion')
  await page.locator('#networkSettings summary').press('Space')
  await page.locator('#nodes').waitFor()
  await page.waitForFunction(() => document.querySelector('#networkSettings').open)
  await page.locator('#networkSettings summary').press('Space')
  await page.locator('#nodes').waitFor({ state: 'hidden' })
  await page.emulateMedia({ reducedMotion: 'reduce' })
  assert.equal(await input.evaluate(el => getComputedStyle(el, '::picker(select)').transitionDuration), '0s')
  for (const [theme, file, expectedWidth] of [['harbor', 'theme-harbor.webp'], ['forest', 'theme-forest.webp'], ['synthwave', 'theme-synthwave.webp'], ['hangar', 'theme-hangar.webp'], ['castle', 'theme-castle.webp'], ['sunset', 'theme-sunset.webp']]) {
    await page.locator('input[name=theme][value=' + theme + ']').check()
    const loaded = await page.evaluate(async ({ file, expectedWidth }) => {
      const image = new Image()
      image.src = file
      await image.decode()
      const rightSize = expectedWidth ? image.naturalWidth === expectedWidth : image.naturalWidth >= 1000
      return rightSize && getComputedStyle(document.querySelector('.wallpaper'), '::before').backgroundImage.includes(file)
    }, { file, expectedWidth })
    assert.ok(loaded)
    assert.equal(await wallpaperFilter(), 'blur(10px)')
    await page.locator('#themeSettings').scrollIntoViewIfNeeded()
    await page.screenshot({path: 'tests/results/theme-' + theme + '-settings.png', scale: 'css'})
  }
  assert.equal(await page.locator('main').evaluate(el => getComputedStyle(el).filter), 'none')
  await settingsSaved(page)
  await page.reload()
  await page.waitForSelector('body[data-ready=yes][data-theme=sunset]')
  assert.equal(await wallpaperFilter(), 'blur(10px)')
  await page.click('#settingsNav')
  await page.locator('input[name=theme][value=plain]').check()
  assert.ok(await wallpaper.isHidden())
  await settingsSaved(page)
  await page.keyboard.press('Escape')
  await page.waitForSelector('body[data-theme=plain]')
  await page.click('#settingsNav')
  await page.locator('input[name=theme][value=sunset]').check()
  await settingsSaved(page)
  await page.keyboard.press('Escape')
  await page.waitForSelector('body[data-theme=sunset]')
  assert.equal(await wallpaperFilter(), 'blur(10px)')
  console.log('The six wallpapers render with fixed 10 px blur, a chosen theme saves at once and survives reload')
  console.log('Both dropdowns, live mic ring, autosave, audio toggles and tile alignment at four window sizes passed')
} finally {
  await closeNative(runs)
}
