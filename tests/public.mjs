// Explicit Internet integration check. Both endpoints and audio are synthetic.
import { setup, media, delay, result } from './harness.mjs'
const nodes = ['wss://relay.damus.io', 'wss://nos.lol', 'wss://relay.primal.net']
const h = await setup({
  nodes,
  stun: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'],
})
const report = { nodes, syntheticEndpointsOnOnePC: true }
try {
  const a = await h.client('Test A'),
    b = await h.client('Test B'),
    inv = await h.create(a)
  await h.joinRoom(b, inv)
  await Promise.all([media(a, 1, 85000), media(b, 1, 85000)])
  await b.keyboard.press('Control+Alt+D')
  report.summary = await b.innerText('#summary')
  report.pass = true
} catch (e) {
  report.pass = false
  report.error = e.message
  for (const p of h.pages) {
    await p.keyboard.press('Control+Alt+D')
    console.error(await p.innerText('#summary'))
  }
  process.exitCode = 1
} finally {
  console.log(JSON.stringify(report))
  await result('public', report)
  await h.close()
}
