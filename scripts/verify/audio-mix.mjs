// Test audio for the separation checks: deterministic "music" (chords with harmonics, a bass line, kick and hi-hat),
// 16-bit WAV reading and writing, and measuring how much of a known speech and music signal a stem holds.
import { readFileSync, writeFileSync } from 'node:fs';

export const RATE = 48000;

/** Mono or interleaved 16-bit PCM WAV: { rate, channels: Float32Array[] }. */
export function readWav(path) {
  const b = readFileSync(path);
  let o = 12, fmt = null;
  while (o + 8 <= b.length) {
    const id = b.toString('ascii', o, o + 4), size = b.readUInt32LE(o + 4);
    if (id === 'fmt ') fmt = { ch: b.readUInt16LE(o + 10), rate: b.readUInt32LE(o + 12), bits: b.readUInt16LE(o + 22) };
    if (id === 'data') {
      if (!fmt || fmt.bits !== 16) throw new Error(`${path}: not 16-bit PCM`);
      const n = Math.floor(size / 2 / fmt.ch);
      const chans = Array.from({ length: fmt.ch }, () => new Float32Array(n));
      for (let i = 0; i < n; i++) for (let c = 0; c < fmt.ch; c++) chans[c][i] = b.readInt16LE(o + 8 + (i * fmt.ch + c) * 2) / 32768;
      return { rate: fmt.rate, channels: chans };
    }
    o += 8 + size + (size % 2);
  }
  throw new Error(`${path}: no data chunk`);
}

export function writeWav(path, chans, rate = RATE) {
  const n = chans[0].length, ch = chans.length;
  const buf = Buffer.alloc(44 + n * ch * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * ch * 2, 4); buf.write('WAVE', 8); buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(ch, 22); buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * ch * 2, 28); buf.writeUInt16LE(ch * 2, 32); buf.writeUInt16LE(16, 34); buf.write('data', 36); buf.writeUInt32LE(n * ch * 2, 40);
  for (let i = 0; i < n; i++) for (let c = 0; c < ch; c++) buf.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(chans[c][i] * 32767))), 44 + (i * ch + c) * 2);
  writeFileSync(path, buf);
}

/** Seconds of deterministic music at RATE: four chords, two seconds each, with bass, kick and hi-hat. */
export function makeMusic(seconds) {
  const N = Math.round(seconds * RATE);
  const chords = [[261.63, 329.63, 392.0], [220.0, 261.63, 329.63], [174.61, 220.0, 261.63], [196.0, 246.94, 293.66]];
  let seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff) - 0.5;
  const x = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    const t = i / RATE, c = chords[Math.floor(t / 2) % 4];
    let v = 0;
    for (const f of c) for (let h = 1; h <= 4; h++) v += Math.sin(2 * Math.PI * f * h * t) / (h * h);
    v *= 0.045;
    v += 0.12 * Math.sin(2 * Math.PI * (c[0] / 2) * t);
    const kb = t % 0.5; v += 0.35 * Math.exp(-25 * kb) * Math.sin(2 * Math.PI * (50 + 80 * Math.exp(-40 * kb)) * kb);
    const hb = (t + 0.25) % 0.5; v += 0.06 * Math.exp(-80 * hb) * rnd();
    x[i] = v;
  }
  return x;
}

export const rms = (x) => Math.sqrt(x.reduce((a, v) => a + v * v, 0) / x.length);
const dot = (a, b, n, lag = 0) => { let d = 0; for (let i = Math.max(0, -lag); i < n - Math.max(0, lag); i++) d += a[i] * b[i + lag]; return d; };

/**
 * How much of `speech` and `music` the signal y holds (least squares y ~ a*speech + b*music): the two gains, and
 * the speech-to-music power ratio inside y in dB.
 */
export function project(y, speech, music) {
  const n = Math.min(y.length, speech.length, music.length);
  const ss = dot(speech, speech, n), mm = dot(music, music, n), sm = dot(speech, music, n), ys = dot(y, speech, n), ym = dot(y, music, n);
  const det = ss * mm - sm * sm;
  const a = (ys * mm - ym * sm) / det, b = (ym * ss - ys * sm) / det;
  return { speechGain: a, musicGain: b, speechToMusicDb: 10 * Math.log10((a * a * ss) / Math.max(1e-12, b * b * mm)) };
}

/** The lag (samples, within +-max) at which y lines up best with x. */
export function bestLag(x, y, max = 480) {
  const n = Math.min(x.length, y.length);
  let best = -Infinity, at = 0;
  for (let lag = -max; lag <= max; lag++) { const d = dot(x, y, n, lag); if (d > best) { best = d; at = lag; } }
  return at;
}
