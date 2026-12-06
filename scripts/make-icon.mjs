// Renders the Mira brand mark (the top-bar logo) into desktop/assets/MeshTalk.ico.
// Run: node scripts/make-icon.mjs
import { chromium } from 'playwright-core'
import { writeFileSync } from 'node:fs'

const sizes = [16, 20, 24, 32, 40, 48, 64, 96, 128, 256]
const svg = (n) => {
  // Mira: a core with a satellite on an open orbit. Small sizes get a tighter margin and bolder strokes.
  const m = n <= 24 ? 0.03 : 0.06, s = 1 - 2 * m
  const stroke = n <= 24 ? 7.5 : 5.5, core = n <= 24 ? 11 : 9.5, moon = n <= 24 ? 9 : 7.5
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${n}" height="${n}" viewBox="${-m * 100 / s} ${-m * 100 / s} ${100 / s} ${100 / s}">
    <defs><linearGradient id="g" x1="0.15" y1="0" x2="0.85" y2="1"><stop offset="0" stop-color="#b3b8e4"/><stop offset="1" stop-color="#636aa8"/></linearGradient>
    <linearGradient id="h" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff" stop-opacity=".3"/><stop offset=".5" stop-color="#fff" stop-opacity="0"/></linearGradient></defs>
    <rect width="100" height="100" rx="30" fill="url(#g)"/>
    ${n >= 32 ? '<rect width="100" height="100" rx="30" fill="url(#h)" opacity=".5"/>' : ''}
    <path d="M69.1 30.9A27 27 0 1 1 50 23" fill="none" stroke="#121534" stroke-width="${stroke}" stroke-linecap="round"/>
    <circle cx="50" cy="50" r="${core}" fill="#121534"/><circle cx="69.1" cy="30.9" r="${moon}" fill="#121534"/></svg>`
}
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: true })
const page = await browser.newPage()
const images = []
for (const n of sizes) {
  await page.setViewportSize({ width: n, height: n })
  await page.setContent(`<style>html,body{margin:0;background:transparent}</style>${svg(n)}`)
  images.push(await page.locator('svg').screenshot({ omitBackground: true }))
}
await browser.close()
// ICO container with PNG-compressed entries (Windows Vista and later).
const header = Buffer.alloc(6 + 16 * images.length)
header.writeUInt16LE(1, 2); header.writeUInt16LE(images.length, 4)
let offset = header.length
images.forEach((png, i) => {
  const n = sizes[i], e = 6 + 16 * i
  header[e] = n >= 256 ? 0 : n; header[e + 1] = n >= 256 ? 0 : n
  header.writeUInt16LE(1, e + 4); header.writeUInt16LE(32, e + 6)
  header.writeUInt32LE(png.length, e + 8); header.writeUInt32LE(offset, e + 12)
  offset += png.length
})
writeFileSync('desktop/assets/MeshTalk.ico', Buffer.concat([header, ...images]))
writeFileSync('desktop/assets/MeshTalk-256.png', images.at(-1))
console.log('icon', offset, 'bytes')
