import { join } from 'node:path';
import { assert, sh, tmp, root, fixture, vitest } from '../lib.mjs';
import { launchEditor, addToTimeline, exportAndWait } from '../edit-lib.mjs';
import { mcpConnect, call } from '../swipe-lib.mjs';
import { must } from '../agent-lib.mjs';
import { RATE, readWav, writeWav, makeMusic, rms, project, bestLag } from '../audio-mix.mjs';

// Voice and music separation: the native isolate command on a hard (0 dB) mix of speech and music, then the app:
// a video whose sound is speech over music, separated from the inspector into a Voice and a Music lane as one undo
// step, rendered into the export, and separated again by an MCP agent.
const S = 1_000_000;
const native = join(root, 'native', 'DirectorKit', '.build', 'release', 'director-native');
const ff = (args) => sh(join(root, 'apps', 'desktop', 'build', 'sidecars', 'bin', 'ffmpeg'), ['-v', 'error', '-y', ...args]);

export default async function () {
  const unit = vitest(['packages/agent/test/separate.test.ts', 'packages/engine/test/stems.test.ts'], { min: 6 });
  const dir = tmp('separate');
  const notes = [];

  // 1. The mix: the speech fixture at 48 kHz plus generated music at the same loudness (0 dB speech to music).
  ff(['-i', fixture('speech.wav'), '-ar', String(RATE), '-ac', '1', '-c:a', 'pcm_s16le', join(dir, 'speech48.wav')]);
  const speech = readWav(join(dir, 'speech48.wav')).channels[0];
  const raw = makeMusic(speech.length / RATE);
  const k = rms(speech) / rms(raw);
  const music = raw.map((v) => v * k);
  const mix = speech.map((v, i) => v + music[i]);
  writeWav(join(dir, 'mix.wav'), [mix]);
  writeWav(join(dir, 'mix-stereo.wav'), [mix, mix.map((v, i) => 0.8 * speech[i] + music[i])]);
  const before = project(mix, speech, music).speechToMusicDb;
  assert(Math.abs(before) < 0.5, `the mix is about 0 dB speech to music: ${before.toFixed(2)}`);

  // 2. Native: voice and rest stems, mono and stereo.
  for (const [name, input] of [['mono', 'mix.wav'], ['stereo', 'mix-stereo.wav']]) {
    const out = sh(native, ['isolate', '--file', join(dir, input), '--voice', join(dir, `${name}-voice.wav`), '--rest', join(dir, `${name}-rest.wav`)]).stdout.trim().split('\n');
    const last = JSON.parse(out[out.length - 1]);
    assert(last.channels === (name === 'mono' ? 1 : 2) && last.rate === RATE && Math.abs(last.seconds - speech.length / RATE) < 0.01, `isolate ${name}: ${out[out.length - 1]}`);
    assert(out.some((l) => /"progress"/.test(l)), 'progress lines');
    const v = readWav(join(dir, `${name}-voice.wav`)).channels, r = readWav(join(dir, `${name}-rest.wav`)).channels;
    const src = readWav(join(dir, input)).channels;
    assert(v.length === src.length && v[0].length === src[0].length, `${name}: stems have the input's channels and length`);
    const pv = project(v[0], speech, music), pr = project(r[0], speech, music);
    assert(pv.speechToMusicDb >= 15, `${name} voice stem holds ${pv.speechToMusicDb.toFixed(1)} dB more speech than music (need 15)`);
    assert(pr.speechToMusicDb <= -15, `${name} rest stem holds ${(-pr.speechToMusicDb).toFixed(1)} dB more music than speech (need 15)`);
    assert(pv.speechGain > 0.8 && pr.musicGain > 0.8, `${name}: the stems keep their part at level (voice ${pv.speechGain.toFixed(2)}, music ${pr.musicGain.toFixed(2)})`);
    const lag = bestLag(speech, v[0]);
    assert(lag === 0, `${name}: the voice is sample-aligned (lag ${lag})`);
    let worst = 0;
    for (let c = 0; c < src.length; c++) for (let i = 0; i < src[c].length; i++) worst = Math.max(worst, Math.abs(v[c][i] + r[c][i] - src[c][i]));
    assert(worst <= 3 / 32768, `${name}: voice + rest rebuilds the input (worst ${Math.round(worst * 32768)} LSB)`);
    notes.push(`${name}: voice ${pv.speechToMusicDb.toFixed(1)} dB speech over music, rest ${(-pr.speechToMusicDb).toFixed(1)} dB music over speech, lag 0, rebuilds within ${Math.round(worst * 32768)} LSB`);
  }

  // Long files go through in segments (60 s; 8 s here so the 27 s mix has seams): the result matches one whole pass.
  sh(native, ['isolate', '--file', join(dir, 'mix.wav'), '--voice', join(dir, 'seg-voice.wav'), '--rest', join(dir, 'seg-rest.wav'), '--segment', '8']);
  const whole = readWav(join(dir, 'mono-voice.wav')).channels[0], seg = readWav(join(dir, 'seg-voice.wav')).channels[0];
  let seamWorst = 0;
  for (let i = 0; i < whole.length; i++) seamWorst = Math.max(seamWorst, Math.abs(whole[i] - seg[i]));
  const ps = project(seg, speech, music);
  assert(seg.length === whole.length && seamWorst * 32768 <= 600 && ps.speechToMusicDb >= 15, `segmented: ${seg.length} vs ${whole.length} samples, worst difference ${Math.round(seamWorst * 32768)} LSB, ${ps.speechToMusicDb.toFixed(1)} dB`);
  notes.push(`in 8 s segments: within ${Math.round(seamWorst * 32768)} LSB of one whole pass`);

  // 3. In the app: a vertical video whose sound is that mix.
  const video = join(dir, 'talk-with-music.mp4');
  ff(['-i', fixture('vertical-1080x1920.mp4'), '-i', join(dir, 'mix.wav'), '-map', '0:v', '-map', '1:a', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '256k', '-shortest', video]);
  const out = tmp('separate-export');
  const { app, win } = await launchEditor({ preset: 'vertical-1080', env: { DIRECTOR_EXPORT_DIR: out } });
  try {
    const [id] = await win.evaluate(async (p) => (await globalThis.__directorLibrary.importPaths([p])).map((m) => m.id), video);
    await addToTimeline(win, id, 0, 'camera');
    const doc = () => win.evaluate(() => globalThis.__directorProject().doc);
    const cam = (await doc()).lanes.find((l) => l.kind === 'camera').clips[0];
    await win.evaluate((id) => globalThis.__directorEditCmd.setEdit({ selection: [id] }), cam.id);
    await win.waitForSelector('[data-testid="separate-audio"]', { timeout: 10_000 });
    assert(!(await win.isDisabled('[data-testid="separate-audio"]')), 'Separate is enabled on a clip with sound');
    await win.click('[data-testid="separate-audio"]');
    await win.waitForFunction(() => globalThis.__directorProject().undoLabel === 'Separate voice and music', null, { timeout: 120_000 });
    const d1 = await doc();
    const all = d1.lanes.flatMap((l) => l.clips.map((c) => ({ ...c, lane: l.kind })));
    const c1 = all.find((c) => c.id === cam.id);
    const voice = all.find((c) => c.meta?.stemOf === cam.id && c.meta.stem === 'voice');
    const rest = all.find((c) => c.meta?.stemOf === cam.id && c.meta.stem === 'rest');
    assert(c1.audio.muted && voice && rest, 'clip muted, voice and rest added');
    assert(voice.lane === 'voice' && rest.lane === 'music', `lanes: ${voice.lane}, ${rest.lane}`);
    assert([voice, rest].every((x) => x.start === c1.start && x.in === c1.in && x.out === c1.out && x.linkGroup === c1.linkGroup && !x.audio.muted), 'in sync and linked');
    assert(rest.audio.gainDb.value === -12, `music at -12 dB: ${rest.audio.gainDb.value}`);
    const toast = await win.evaluate(() => [...document.querySelectorAll('.toast')].map((t) => t.textContent).join(' | '));
    assert(/Separated the clip at 0:00/.test(toast ?? '') && /Undo/.test(toast ?? ''), `toast says what happened and offers Undo: ${toast}`);
    await win.waitForSelector(`[data-testid="separate-audio"]`);
    notes.push('inspector: one undo step, clip muted, voice on Voice, music and background on Music at -12 dB, linked');

    // The render uses the stems: with the music part off, the exported sound is the voice.
    await win.evaluate((id) => { const p = globalThis.__directorProject(); const c = p.doc.lanes.flatMap((l) => l.clips).find((x) => x.id === id); globalThis.__directorProjectApply([{ op: 'updateClip', id, patch: { audio: { ...c.audio, gainDb: { value: -60 } } } }], 'Music off'); }, rest.id);
    const job = await exportAndWait(win, 'reels-30', join(out, 'voice-only.mp4'), { fromUs: 0, toUs: 8 * S });
    assert(job.status === 'done', `export: ${job.status} ${job.error ?? ''}`);
    ff(['-i', join(out, 'voice-only.mp4'), '-vn', '-ac', '1', '-ar', String(RATE), '-c:a', 'pcm_s16le', join(dir, 'export.wav')]);
    const ex = readWav(join(dir, 'export.wav')).channels[0];
    const lag = bestLag(speech.subarray(0, 8 * RATE), ex.subarray(0, 8 * RATE), 4800);
    const aligned = ex.subarray(Math.max(0, lag));
    const pe = project(aligned, speech.subarray(0, aligned.length), music.subarray(0, aligned.length));
    assert(pe.speechToMusicDb >= 12, `the export with the music part off is ${pe.speechToMusicDb.toFixed(1)} dB speech over music (need 12)`);
    notes.push(`export with music off: ${pe.speechToMusicDb.toFixed(1)} dB speech over music (the mix was 0 dB)`);

    // Undo twice: the music level, then the separation; the clip's own sound is back.
    await win.evaluate(() => { globalThis.__directorUndo(); globalThis.__directorUndo(); });
    const d2 = await doc();
    assert(!d2.lanes.flatMap((l) => l.clips).some((c) => c.meta?.stemOf) && !d2.lanes.flatMap((l) => l.clips).find((c) => c.id === cam.id).audio.muted, 'undo removes the parts and unmutes the clip');

    // An MCP agent separates it again, with the music at -20 dB.
    const { client } = await mcpConnect(win, { name: 'separate-check' });
    await call(win, 'agent:setMode', { mode: 'auto' });
    const r = await must(client, 'separate_audio', { clip: cam.id, restDb: -20 });
    const d3 = await doc();
    const rest3 = d3.lanes.flatMap((l) => l.clips).find((c) => c.id === r.restClip);
    assert(rest3 && rest3.audio.gainDb.value === -20 && r.voiceClip, `agent: ${JSON.stringify(r)}`);
    await client.close();
    notes.push('MCP separate_audio at -20 dB');
  } finally { await app.close(); }
  return `${unit}; ${notes.join('; ')}`;
}
