import { WebSocketServer, WebSocket } from 'ws'
import { createServer as http } from 'node:http'
import { createServer as https } from 'node:https'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { verifyEvent } from 'nostr-tools/pure'

export function listen({ host = '127.0.0.1', port = 8484, cert, key } = {}) {
  if (!cert && !['127.0.0.1', '::1', 'localhost'].includes(host))
    throw Error('A public listener requires TLS')
  const reply = (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' })
    res.end('MeshTalk rendezvous\n')
  }
  const srv = cert
    ? https({ cert: readFileSync(cert), key: readFileSync(key), minVersion: 'TLSv1.2' }, reply)
    : http(reply)
  const ws = new WebSocketServer({ noServer: true, maxPayload: 25000, perMessageDeflate: false })
  srv.maxConnections = 160
  const perIP = new Map()
  srv.on('upgrade', (req, socket, head) => {
    const ip = socket.remoteAddress
    if (ws.clients.size >= 128 || (perIP.get(ip) || 0) >= 20) {
      socket.destroy()
      return
    }
    ws.handleUpgrade(req, socket, head, (client) => {
      perIP.set(ip, (perIP.get(ip) || 0) + 1)
      client.once('close', () => {
        const n = perIP.get(ip) - 1
        if (n) perIP.set(ip, n)
        else perIP.delete(ip)
      })
      ws.emit('connection', client)
    })
  })
  ws.on('connection', (client) => {
    let tokens = 150,
      last = Date.now()
    client.alive = true
    client.on('pong', () => {
      client.alive = true
    })
    client.on('error', () => {})
    client.on('message', (data, binary) => {
      const time = Date.now()
      tokens = Math.min(150, tokens + (time - last) * 0.035)
      last = time
      if (binary || tokens < 1) {
        client.close(1008)
        return
      }
      tokens--
      try {
        const m = JSON.parse(data)
        if (
          m[0] === 'REQ' &&
          m[1] === 'room' &&
          m[2]?.kinds?.[0] === 21947 &&
          Array.isArray(m[2]?.['#t']) && m[2]['#t'].length > 0 && m[2]['#t'].length <= 48 &&
          m[2]['#t'].every(t => typeof t === 'string' && /^[\w-]{43}$/.test(t))
        ) {
          client.topics = new Set(m[2]['#t'])
          client.send('["EOSE","room"]')
          return
        }
        const e = m[1]
        if (
          m[0] !== 'EVENT' ||
          !client.topics ||
          e.kind !== 21947 ||
          !client.topics.has(e.tags?.[0]?.[1]) ||
          e.tags[0][0] !== 't' ||
          e.tags.length > 2 ||
          !verifyEvent(e)
        )
          return
        if (Math.abs(time / 1000 - e.created_at) > 75) {
          client.send(JSON.stringify(['OK', e.id, false, 'invalid: created_at is outside the allowed window']))
          return
        }
        const frame = JSON.stringify(['EVENT', 'room', e])
        for (const other of ws.clients)
          if (
            other !== client &&
            other.topics?.has(e.tags[0][1]) &&
            other.readyState === WebSocket.OPEN &&
            other.bufferedAmount < 65536
          )
            other.send(frame)
        client.send(JSON.stringify(['OK', e.id, true, '']))
      } catch {}
    })
  })
  const pulse = setInterval(() => {
    for (const socket of ws.clients) {
      if (!socket.alive) {
        socket.terminate()
        continue
      }
      socket.alive = false
      socket.ping()
    }
  }, 30000)
  pulse.unref()
  srv.on('close', () => {
    clearInterval(pulse)
    ws.close()
  })
  srv.listen(port, host)
  return {
    srv,
    ws,
    close() {
      for (const c of ws.clients) c.terminate()
      srv.close()
    },
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { srv } = listen({
    host: process.env.HOST,
    port: Number(process.env.PORT || 8484),
    cert: process.env.TLS_CERT,
    key: process.env.TLS_KEY,
  })
  srv.on('listening', () => console.log('MeshTalk rendezvous listening'))
}
