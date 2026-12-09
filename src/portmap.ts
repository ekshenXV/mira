import { host, native } from './storage'

// The home router can open a port for a call on request (UPnP, NAT-PMP or PCP). The router's
// public address with that port then goes to the other side as one more way to reach us, next to
// the usual ones. Nothing changes for anyone whose router cannot do it.
const HOME = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)\d+\.\d+$/
const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/

/** For a call socket on the home network, asks the router to open it; returns the extra candidate. */
export async function openPort(c: RTCIceCandidate): Promise<RTCIceCandidateInit | undefined> {
  if (!native || c.protocol !== 'udp' || c.type !== 'host' || !c.address || !HOME.test(c.address) || !c.port) return
  const r = await host<{ ip: string; port: number } | null>('portMap', { ip: c.address, port: c.port }, 12000).catch(() => null)
  const ip = IPV4.exec(r?.ip ?? '')
  if (!r || !ip || ip.slice(1).some((b) => +b > 255) || !Number.isInteger(r.port) || r.port < 1 || r.port > 65535) return
  // Ranked a little under the candidates the browser finds itself: they are tried first.
  return {
    candidate: `candidate:3049102951 1 udp 1686052351 ${r.ip} ${r.port} typ srflx raddr ${c.address} rport ${c.port} generation 0`,
    sdpMid: c.sdpMid,
    sdpMLineIndex: c.sdpMLineIndex,
    usernameFragment: c.usernameFragment,
  }
}

/** The connection is over: the router closes the port again. */
export function closePort(port: number) {
  if (native) void host('portUnmap', port).catch(() => {})
}
