// Interface sounds, the "warm marimba" set made by scripts/make-sounds.py: a felt mallet on low
// wooden bars, round and short. Arrivals climb, departures fall, the microphone slides down when off
// and up when on. The Ogg Opus files are bundled into the script, so there is nothing extra to
// download or package, and each file already carries its level: your own arrival loudest.
import roomJoin from '../ui/sounds/room_join.ogg'
import roomLeave from '../ui/sounds/room_leave.ogg'
import userJoin from '../ui/sounds/user_join.ogg'
import userLeave from '../ui/sounds/user_leave.ogg'
import deafen from '../ui/sounds/deafen.ogg'
import undeafen from '../ui/sounds/undeafen.ogg'
import connectionLost from '../ui/sounds/connection_lost.ogg'
import connectionRestored from '../ui/sounds/connection_restored.ogg'
import message from '../ui/sounds/message.ogg'

const tones = { roomJoin, roomLeave, userJoin, userLeave, deafen, undeafen, connectionLost, connectionRestored, message }
type Tone = keyof typeof tones

// Which tone each cue plays. The microphone and the sound share one pair: off falls, on rises.
const cues = {
  join: 'roomJoin',
  leave: 'roomLeave',
  peerJoin: 'userJoin',
  peerLeave: 'userLeave',
  mute: 'deafen',
  unmute: 'undeafen',
  deafen: 'deafen',
  undeafen: 'undeafen',
  lost: 'connectionLost',
  restored: 'connectionRestored',
  message: 'message',
} satisfies Record<string, Tone>
export type Cue = keyof typeof cues

// The files' own levels, taken down about 10 dB: quiet enough to sit well under the voices.
const LEVEL = 0.3

// Decoded once, off any real output device, so no autoplay rule stands in the way and the first
// cue does not wait for it.
let decoded: Promise<Map<Tone, AudioBuffer>> | undefined
export function prepare() {
  return (decoded ??= (async () => {
    const c = new OfflineAudioContext({ numberOfChannels: 1, length: 1, sampleRate: 48000 })
    const list = await Promise.all(
      (Object.keys(tones) as Tone[]).map(async (tone) => [tone, await c.decodeAudioData(tones[tone].slice().buffer)] as const),
    )
    return new Map(list)
  })().catch((e) => {
    decoded = undefined // the next cue tries again
    throw e
  }))
}

type SinkContext = AudioContext & { setSinkId?: (id: string) => Promise<void>; sinkId?: string }
let ctx: SinkContext | undefined

/** Plays a cue on the chosen output device, at the app's output volume. */
export function play(cue: Cue, volume: number, sink = '') {
  // Announced for the tests, which have no ears.
  dispatchEvent(new CustomEvent('mira-cue', { detail: cue }))
  if (volume <= 0) return
  try {
    const c = (ctx ??= new AudioContext({ latencyHint: 'interactive' }) as SinkContext)
    if (c.state === 'suspended') void c.resume().catch(() => {})
    if (c.setSinkId && (c.sinkId ?? '') !== sink) void c.setSinkId(sink).catch(() => {})
    const asked = performance.now()
    void prepare()
      .then((buffers) => {
        // A cue that comes much later than its moment would only confuse.
        if (performance.now() - asked > 1000) return
        const tone = cues[cue],
          source = c.createBufferSource(),
          gain = c.createGain()
        source.buffer = buffers.get(tone)!
        gain.gain.value = LEVEL * Math.min(1, volume)
        source.connect(gain).connect(c.destination)
        source.start()
        // And this one once it really sounds, for the tests to see that the bundled files decode.
        const detail = { cue, tone, seconds: source.buffer.duration, level: gain.gain.value }
        dispatchEvent(new CustomEvent('mira-sound', { detail }))
      })
      .catch(() => {})
  } catch {
    // Sounds are a nicety; a missing audio device must never break the app.
  }
}
