"""Synthesises Mira's interface sounds, the "warm marimba" set, into ui/sounds as Ogg Opus.

Usage: python scripts/make-sounds.py
Needs numpy and ffmpeg (with libopus) on PATH. Each sound is matched to a fixed average loudness,
so the app's own level (LEVEL in src/sounds.ts) keeps the same balance against the voices.
"""
import numpy as np, wave, os, subprocess, tempfile
SR = 48000
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

# Average loudness of each sound in dBFS: your own arrival loudest, others softer.
MEAN = {'room_join': -20.3, 'room_leave': -21.3, 'user_join': -24.1, 'user_leave': -24.9, 'deafen': -23.9,
        'undeafen': -24.0, 'connection_lost': -21.6, 'connection_restored': -21.3, 'message': -22.6}

def note_hz(n):  # 'C5' etc
    names = {'C': -9, 'C#': -8, 'D': -7, 'D#': -6, 'E': -5, 'F': -4, 'F#': -3, 'G': -2, 'G#': -1, 'A': 0, 'A#': 1, 'B': 2}
    return 440 * 2 ** ((names[n[:-1]] + 12 * (int(n[-1]) - 4)) / 12)

def lowpass(x, cutoff):
    # gentle one-pole, twice
    a = np.exp(-2 * np.pi * cutoff / SR)
    for _ in range(2):
        y = np.zeros_like(x); s = 0.0
        for i, v in enumerate(x):
            s = (1 - a) * v + a * s; y[i] = s
        x = y
    return x

VOICES = {
    # Warm marimba: a felt mallet on a low wooden bar, round and short, almost no overtone.
    'warm': dict(partials=[(1, 1.0), (3.93, 0.06), (2.0, 0.05)], attack=0.004, tau=0.16, octave=-1, cutoff=2000, detune=0),
}

def tone(f0, f1, dur, v, n):
    t = np.arange(n) / SR
    glide = np.where(t < dur, f0 + (f1 - f0) * np.clip(t / dur, 0, 1), f1)
    phase = 2 * np.pi * np.cumsum(glide) / SR
    out = np.zeros(n)
    for ratio, amp in v['partials']:
        decay = np.exp(-t / (v['tau'] / (1 + 0.6 * (ratio - 1))))  # higher partials fade sooner
        out += amp * np.sin(ratio * phase) * decay
        if v['detune']:
            out += amp * 0.7 * np.sin(ratio * phase * (1 + v['detune'] / 1200)) * decay
    env = np.minimum(1, t / v['attack'])
    env = env * env * (3 - 2 * env)  # smooth start
    return out * env

# Each sound: list of (start s, from note, to note, glide s, weight)
SCORE = {
    'room_join':           [(0, 'C5', 'C5', 0, 0.8), (0.07, 'E5', 'E5', 0, 0.85), (0.14, 'G5', 'G5', 0, 1)],
    'room_leave':          [(0, 'G5', 'G5', 0, 1), (0.07, 'E5', 'E5', 0, 0.85), (0.14, 'C5', 'C5', 0, 0.8)],
    'user_join':           [(0, 'E5', 'E5', 0, 0.85), (0.08, 'A5', 'A5', 0, 1)],
    'user_leave':          [(0, 'A5', 'A5', 0, 1), (0.08, 'E5', 'E5', 0, 0.85)],
    'deafen':              [(0, 'G5', 'D5', 0.09, 1)],
    'undeafen':            [(0, 'D5', 'G5', 0.09, 1)],
    'connection_lost':     [(0, 'A4', 'A4', 0, 1), (0.12, 'F4', 'F4', 0, 0.9)],
    'connection_restored': [(0, 'F4', 'F4', 0, 0.9), (0.12, 'C5', 'C5', 0, 1)],
    'message':             [(0, 'A5', 'A5', 0, 0.75), (0.055, 'E6', 'E6', 0, 1)],
}
LENGTH = {'room_join': 0.55, 'room_leave': 0.55, 'user_join': 0.42, 'user_leave': 0.42, 'deafen': 0.32,
          'undeafen': 0.32, 'connection_lost': 0.6, 'connection_restored': 0.6, 'message': 0.42}

def write(path, x):
    pcm = (np.clip(x, -1, 1) * 32767).astype('<i2')
    with wave.open(path, 'wb') as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(SR); w.writeframes(pcm.tobytes())

v = VOICES['warm']
with tempfile.TemporaryDirectory() as temp:
    for sound, notes in SCORE.items():
        L = LENGTH[sound]; n = int(L * SR); mix = np.zeros(n)
        for start, a, b, g, w in notes:
            shift = 2.0 ** (v['octave'] - 1)  # two octaves below the written notes
            s = int(start * SR)
            mix[s:] += w * tone(note_hz(a) * shift, note_hz(b) * shift, g if g else 1e-3, v, n - s)
        mix = lowpass(mix, v['cutoff'])
        fade = int(0.04 * SR); mix[-fade:] *= np.linspace(1, 0, fade) ** 2
        mix *= 10 ** (MEAN[sound] / 20) / np.sqrt(np.mean(mix ** 2))
        if np.max(np.abs(mix)) > 0.5: mix *= 0.5 / np.max(np.abs(mix))
        wav = os.path.join(temp, sound + '.wav')
        write(wav, mix)
        subprocess.run(['ffmpeg', '-hide_banner', '-loglevel', 'error', '-y', '-i', wav, '-c:a', 'libopus', '-b:a', '64k',
                        '-ar', '48000', '-ac', '1', '-map_metadata', '-1', os.path.join(ROOT, 'ui', 'sounds', sound + '.ogg')], check=True)
print('ui/sounds updated')
