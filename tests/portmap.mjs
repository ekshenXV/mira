// The home router opens a port for each call connection: PCP, NAT-PMP and UPnP against stand-in
// routers, so no real router is touched. `node tests/portmap.mjs real` instead asks this
// computer's own router once (opening and at once closing one port) and reports what it speaks.
import assert from 'node:assert/strict'
import { createSocket } from 'node:dgram'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { networkInterfaces } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { copyRoomLink, result } from './harness.mjs'
import { nativeClient, closeNative } from './webview.mjs'

const report = { checks: [] }
const ok = (m) => {
  report.checks.push(m)
  console.log(m)
}
const runs = []
const homes = Object.values(networkInterfaces()).flat()
  .filter((a) => a.family === 'IPv4' && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a.address)).map((a) => a.address)
const home = homes[0]
assert.ok(home, 'this test needs a home-network IPv4 address')

if (process.argv[2] === 'real') {
  try {
    const p = await nativeClient(runs)
    const port = 40000 + Math.floor(Math.random() * 20000)
    const started = Date.now()
    // Like the app, try each home address: only the one on the router's network gets an answer.
    let got = null
    for (const [i, ip] of homes.entries()) {
      got = await p.evaluate(([ip, port, id]) => new Promise((ok, fail) => {
        // The page's own bridge is internal; talk to the shell the same way it does.
        const on = (e) => {
          if (e.data?.id !== id) return
          window.chrome.webview.removeEventListener('message', on)
          e.data.error ? fail(Error(e.data.error)) : ok(e.data.value)
        }
        window.chrome.webview.addEventListener('message', on)
        window.chrome.webview.postMessage({ id, op: 'portMap', value: { ip, port } })
      }), [ip, port, 987600 + i])
      if (got) break
    }
    report.real = { took: Date.now() - started, result: got && { via: got.via, port: got.port } }
    console.log(got ? `router opened a port via ${got.via} in ${report.real.took} ms` : `router did not open a port (${report.real.took} ms)`)
    if (got) {
      await p.evaluate((port) => window.chrome.webview.postMessage({ id: 987655, op: 'portUnmap', value: port }), port)
      await delay(1500)
      console.log('and closed it again')
    }
  } finally {
    await closeNative(runs)
  }
  process.exit(0)
}

// ---- Stand-in routers.
const seen = { pcp: [], natpmp: [], upnp: [] }
const epoch = () => Math.floor(process.uptime())
function pmpServer(pcp) {
  const s = createSocket('udp4')
  s.on('message', (m, from) => {
    const reply = (b) => s.send(b, from.port, from.address)
    if (m[0] === 2) {
      if (!pcp) return reply(Buffer.from([0, 128 + (m[1] & 127), 0, 1, 0, 0, 0, 0])) // NAT-PMP only: unsupported version
      const life = m.readUInt32BE(4), inner = m.readUInt16BE(40)
      seen.pcp.push({ inner, life })
      const r = Buffer.alloc(60)
      r[0] = 2; r[1] = 0x81
      r.writeUInt32BE(life, 4); r.writeUInt32BE(epoch(), 8)
      m.copy(r, 24, 24, 40) // nonce, protocol
      r.writeUInt16BE(inner, 40); r.writeUInt16BE(life ? inner + 1 : 0, 42)
      r[54] = r[55] = 0xff
      Buffer.from([203, 0, 113, 10]).copy(r, 56)
      return reply(r)
    }
    if (pcp) return
    if (m[1] === 0) {
      const r = Buffer.alloc(12)
      r[1] = 128; r.writeUInt32BE(epoch(), 4); Buffer.from([203, 0, 113, 20]).copy(r, 8)
      return reply(r)
    }
    if (m[1] === 1) {
      const inner = m.readUInt16BE(4), life = m.readUInt32BE(8)
      seen.natpmp.push({ inner, life })
      const r = Buffer.alloc(16)
      r[1] = 129; r.writeUInt32BE(epoch(), 4); r.writeUInt16BE(inner, 8); r.writeUInt16BE(life ? inner + 1 : 0, 10); r.writeUInt32BE(life, 12)
      return reply(r)
    }
  })
  s.bind(0, '127.0.0.1')
  return s
}
const pcp = pmpServer(true), natpmp = pmpServer(false)
const closed = createSocket('udp4') // a gateway where nothing answers
await Promise.all([once(pcp, 'listening'), once(natpmp, 'listening'), once(closed, 'listening').catch(() => {}), closed.bind(0, '127.0.0.1')])
const closedPort = closed.address().port
closed.close()
const service = 'urn:schemas-upnp-org:service:WANIPConnection:1'
const igd = createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/desc.xml') {
    res.setHeader('Content-Type', 'text/xml')
    return res.end(`<?xml version="1.0"?><root xmlns="urn:schemas-upnp-org:device-1-0"><device><deviceType>urn:schemas-upnp-org:device:InternetGatewayDevice:1</deviceType>
      <deviceList><device><deviceList><device><serviceList><service><serviceType>${service}</serviceType><controlURL>/ctl/ip</controlURL></service></serviceList></device></deviceList></device></deviceList></device></root>`)
  }
  let body = ''
  req.on('data', (c) => (body += c))
  req.on('end', () => {
    const action = (req.headers.soapaction || '').replace(/"/g, '').split('#')[1]
    const field = (n) => body.match(new RegExp(`<${n}>([^<]*)</${n}>`))?.[1]
    const answer = (inner) => res.end(`<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><u:${action}Response xmlns:u="${service}">${inner}</u:${action}Response></s:Body></s:Envelope>`)
    if (action === 'GetExternalIPAddress') return answer('<NewExternalIPAddress>203.0.113.30</NewExternalIPAddress>')
    if (action === 'AddPortMapping') {
      // The first request asks for a timed lease; this router only keeps permanent ones (error 725).
      if (field('NewLeaseDuration') !== '0') {
        res.statusCode = 500
        return res.end(`<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><s:Fault><detail><UPnPError xmlns="urn:schemas-upnp-org:control-1-0"><errorCode>725</errorCode></UPnPError></detail></s:Fault></s:Body></s:Envelope>`)
      }
      seen.upnp.push({ add: +field('NewExternalPort'), inner: +field('NewInternalPort'), client: field('NewInternalClient') })
      return answer('')
    }
    if (action === 'DeletePortMapping') {
      seen.upnp.push({ remove: +field('NewExternalPort') })
      return answer('')
    }
    res.statusCode = 500
    res.end()
  })
})
igd.listen(0, '127.0.0.1')
await once(igd, 'listening')

try {
  const gateway = (port) => ({ MESHTALK_GATEWAY: '127.0.0.1:' + port })
  const a = await nativeClient(runs, '', { env: gateway(pcp.address().port) }),
    b = await nativeClient(runs, '', { env: gateway(natpmp.address().port) }),
    c = await nativeClient(runs, '', { env: { ...gateway(closedPort), MESHTALK_UPNP: `http://127.0.0.1:${igd.address().port}/desc.xml` } })
  // Note every candidate the other side is given.
  for (const p of [a, b, c])
    await p.evaluate(() => {
      window.added = []
      const add = RTCPeerConnection.prototype.addIceCandidate
      RTCPeerConnection.prototype.addIceCandidate = function (x) {
        if (x?.candidate) window.added.push(x.candidate)
        return add.apply(this, arguments)
      }
    })
  await a.click('#addRoom')
  const invite = await copyRoomLink(a)
  for (const p of [b, c]) {
    await p.fill('#quickInvite', invite)
    await p.waitForSelector('#call:visible')
  }
  for (const p of [a, b, c])
    await p.waitForFunction(() => [...document.querySelectorAll('#members .member:not(.is-self) small')].filter((s) => s.textContent === 'На связи').length === 2, null, { timeout: 45000 })
  ok('three EXEs on one call, each behind a different kind of stand-in router')

  const offered = async (p, ip) => p.waitForFunction((ip) => window.added.some((c) => c.includes(' ' + ip + ' ') && c.includes('typ srflx')), ip, { timeout: 20000 })
  await Promise.all([offered(b, '203.0.113.10'), offered(c, '203.0.113.10'), offered(a, '203.0.113.20'), offered(c, '203.0.113.20'), offered(a, '203.0.113.30'), offered(b, '203.0.113.30')])
  const opened = { pcp: seen.pcp.filter((x) => x.life).length, natpmp: seen.natpmp.filter((x) => x.life).length, upnp: seen.upnp.filter((x) => x.add).length }
  assert.ok(opened.pcp >= 2 && opened.natpmp >= 2 && opened.upnp >= 2, JSON.stringify(seen))
  assert.ok(seen.pcp.every((x) => x.life === 3600 || x.life === 0))
  assert.ok(seen.upnp.filter((x) => x.add).every((x) => homes.includes(x.client) && x.add === x.inner))
  // The address the router gave is exactly the one the others were told.
  const sample = await b.evaluate(() => window.added.find((c) => c.includes(' 203.0.113.10 ')))
  const [, port, , , , raddr, , rport] = sample.split(' ').slice(4)
  assert.equal(+port, +rport + 1)
  assert.ok(homes.includes(raddr))
  report.opened = opened
  ok('PCP, NAT-PMP and UPnP each opened a port per connection, and the others were offered the router\'s address')

  for (const p of [b, c]) await p.click('#leaveRoom')
  await a.click('#leaveRoom')
  await delay(2500)
  const shut = { pcp: seen.pcp.filter((x) => !x.life).length, natpmp: seen.natpmp.filter((x) => !x.life).length, upnp: seen.upnp.filter((x) => x.remove).length }
  assert.deepEqual(shut, opened, JSON.stringify(seen))
  report.closed = shut
  ok('leaving the call closed every port on the router again')
  await result('portmap', report)
} finally {
  await closeNative(runs)
  pcp.close()
  natpmp.close()
  igd.close()
}
