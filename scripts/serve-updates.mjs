import { createServer } from 'node:http'
import { open, appendFile } from 'node:fs/promises'
import { join } from 'node:path'

const feed = join(process.env.LOCALAPPDATA, 'MeshTalk.Release', 'feed')
const port = 31876
const log = join(process.env.LOCALAPPDATA, 'MeshTalk.Release', 'feed-server.log')
// A dropped connection must never take the feed down: record the error and keep serving.
const note = (kind, error) =>
  appendFile(log, new Date().toISOString() + ' ' + kind + ' ' + (error?.stack || error) + '\n').catch(() => {})
process.on('uncaughtException', (error) => note('uncaught', error))
process.on('unhandledRejection', (error) => note('rejection', error))

createServer(async (req, res) => {
  const file = /^\/(?:meshtalk-updates\/)?(latest\.json|(?:Mira|MeshTalk)-\d{1,5}\.\d{1,5}\.\d{1,5}-win-x64-portable\.exe)(?:\?[^#]*)?$/.exec(req.url)?.[1]
  if (!file || !['GET', 'HEAD'].includes(req.method)) {
    res.writeHead(404).end()
    return
  }
  const handle = await open(join(feed, file), 'r').catch(() => undefined)
  if (!handle) {
    res.writeHead(404).end()
    return
  }
  try {
    const manifest = file === 'latest.json'
    const { size } = await handle.stat()
    res.writeHead(200, {
      'Content-Length': size,
      'Content-Type': manifest ? 'application/json' : 'application/octet-stream',
      'Cache-Control': manifest ? 'no-store' : 'public, max-age=3600, immutable',
      'X-Content-Type-Options': 'nosniff',
    })
    if (req.method === 'HEAD') {
      res.end()
      await handle.close()
      return
    }
    const stream = handle.createReadStream()
    res.on('close', () => stream.destroy())
    stream.on('error', () => res.destroy())
    stream.pipe(res)
  } catch (error) {
    note('request', error)
    res.destroy()
    await handle.close().catch(() => {})
  }
}).listen(port, '127.0.0.1')
