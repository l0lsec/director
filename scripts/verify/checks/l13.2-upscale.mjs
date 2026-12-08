import { existsSync, readdirSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { assert, sh, tmp, root, fixture, vitest, ffprobe } from '../lib.mjs';
import { launchEditor, addToTimeline } from '../edit-lib.mjs';
import { mcpConnect, call } from '../swipe-lib.mjs';
import { must, tool } from '../agent-lib.mjs';

// Upscaling: the native command on a natural picture (a macOS desktop photo, made into a clip at 1280x720 and
// shrunk to 640x360) against the true frame and a bicubic resize, colour on colour bars, the size limit, then
// the app: the inspector's Upscale swaps the clip in one undo step, is disabled with the reason on a clip it cannot
// take, and an MCP agent upscales too.
const native = join(root, 'native', 'DirectorKit', '.build', 'release', 'director-native');
const bin = (n) => join(root, 'apps', 'desktop', 'build', 'sidecars', 'bin', n);
const ff = (args) => sh(bin('ffmpeg'), ['-v', 'error', '-y', ...args]);
const W = 1280, H = 720;

/** Raw NV12 of one frame at t: { y: Uint8Array (w*h), uv: Uint8Array (w*h/2, interleaved) }. */
function nv12(path, t, w, h) {
  const r = spawnSync(bin('ffmpeg'), ['-v', 'error', '-ss', String(t), '-i', path, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'nv12', '-'], { maxBuffer: 64 * 1024 * 1024, timeout: 60_000 });
  assert(r.status === 0, `decode ${path}: ${r.stderr}`);
  const buf = r.stdout;
  assert(buf.length >= w * h * 1.5, `decoded ${buf.length} bytes from ${path}, want ${w * h * 1.5}`);
  return { y: buf.subarray(0, w * h), uv: buf.subarray(w * h, w * h * 1.5) };
}
const detail = (y, w) => { let g = 0; for (let i = w + 1; i < y.length; i++) { const dx = y[i] - y[i - 1], dy = y[i] - y[i - w]; g += dx * dx + dy * dy; } return g / y.length; };
const psnr = (a, b) => { let se = 0; for (let i = 0; i < a.length; i++) { const d = a[i] - b[i]; se += d * d; } return 10 * Math.log10(65025 / (se / a.length)); };

function naturalPicture() {
  const dir = '/System/Library/Desktop Pictures';
  const pick = ['Sonoma.heic', 'Ventura Graphic.heic', 'Monterey Graphic.heic'].map((f) => join(dir, f)).find(existsSync)
    ?? readdirSync(dir).filter((f) => f.endsWith('.heic')).map((f) => join(dir, f)).filter((f) => statSync(f).size > 1_000_000)[0];
  assert(pick, 'no macOS desktop picture to make a natural test clip from');
  return pick;
}

export default async function () {
  const unit = vitest(['packages/agent/test/upscale.test.ts'], { min: 7 });
  const dir = tmp('upscale');
  const notes = [];

  // 1. A natural clip: the photo at 1280x720 (the truth), shrunk to 640x360 with sound, and a bicubic resize back up.
  const pic = naturalPicture();
  sh('sips', ['-s', 'format', 'png', '--resampleWidth', String(W), pic, '--out', join(dir, 'wide.png')]);
  sh('sips', ['--cropToHeightWidth', String(H), String(W), join(dir, 'wide.png'), '--out', join(dir, 'truth.png')]);
  ff(['-loop', '1', '-i', join(dir, 'truth.png'), '-t', '2', '-r', '30', '-vf', 'scale=out_range=tv,format=yuv420p', '-color_range', 'tv', '-c:v', 'h264_videotoolbox', '-b:v', '40M', join(dir, 'truth.mp4')]);
  ff(['-i', join(dir, 'truth.mp4'), '-i', fixture('speech.wav'), '-map', '0:v', '-map', '1:a', '-vf', 'scale=640:360:flags=area', '-color_range', 'tv', '-c:v', 'h264_videotoolbox', '-b:v', '10M', '-c:a', 'aac', '-shortest', join(dir, 'small.mp4')]);
  ff(['-i', join(dir, 'small.mp4'), '-vf', 'scale=1280:720:flags=bicubic', '-color_range', 'tv', '-c:v', 'h264_videotoolbox', '-b:v', '40M', join(dir, 'bicubic.mp4')]);

  // 2. Native upscale: twice the size, every frame, the sound kept.
  const out = sh(native, ['upscale', '--file', join(dir, 'small.mp4'), '--out', join(dir, 'up.mov'), '--scale', '2'], { timeout: 120_000 }).stdout.trim().split('\n');
  const last = JSON.parse(out[out.length - 1]);
  const src = ffprobe(join(dir, 'small.mp4')), up = ffprobe(join(dir, 'up.mov'));
  const sv = src.streams.find((s) => s.codec_type === 'video'), uv = up.streams.find((s) => s.codec_type === 'video');
  const sa = src.streams.find((s) => s.codec_type === 'audio'), ua = up.streams.find((s) => s.codec_type === 'audio');
  assert(last.width === W && last.height === H && uv.width === W && uv.height === H, `size: ${JSON.stringify(last)} ${uv.width}x${uv.height}`);
  assert(Number(uv.nb_frames) === Number(sv.nb_frames) && last.frames === Number(sv.nb_frames), `frames: ${uv.nb_frames} of ${sv.nb_frames}`);
  assert(ua && sa && ua.codec_name === sa.codec_name && Math.abs(Number(ua.duration) - Number(sa.duration)) < 0.05, `audio copied: ${ua?.codec_name} ${ua?.duration} vs ${sa?.duration}`);
  assert(out.some((l) => /"progress"/.test(l)), 'progress lines');

  // 3. Detail against the truth and bicubic, and fidelity.
  const t = nv12(join(dir, 'truth.mp4'), 1, W, H), u = nv12(join(dir, 'up.mov'), 1, W, H), b = nv12(join(dir, 'bicubic.mp4'), 1, W, H);
  const dt = detail(t.y, W), du = detail(u.y, W), db = detail(b.y, W);
  assert(du >= 1.25 * db, `upscaled detail ${du.toFixed(2)} is at least 1.25x bicubic ${db.toFixed(2)}`);
  assert(du >= 0.8 * dt, `upscaled detail ${du.toFixed(2)} is at least 0.8x the true frame ${dt.toFixed(2)}`);
  const pu = psnr(u.y, t.y);
  assert(pu >= 38, `upscaled PSNR ${pu.toFixed(1)} dB against the true frame (need 38)`);
  const meanY = (y) => y.reduce((s, v) => s + v, 0) / y.length;
  assert(Math.abs(meanY(u.y) - meanY(t.y)) < 2, `brightness kept: ${meanY(u.y).toFixed(1)} vs ${meanY(t.y).toFixed(1)}`);
  notes.push(`${pic.split('/').pop()} 640x360 -> 1280x720: detail ${du.toFixed(2)} vs bicubic ${db.toFixed(2)} and true ${dt.toFixed(2)}, PSNR ${pu.toFixed(1)} dB, ${uv.nb_frames} frames, ${ua.codec_name} audio kept`);

  // 4. Colour on saturated bars stays within 3 of the source.
  ff(['-i', fixture('cuts-720p.mp4'), '-vf', 'scale=640:360:flags=area', '-t', '3', '-c:v', 'h264_videotoolbox', '-b:v', '8M', join(dir, 'bars.mp4')]);
  sh(native, ['upscale', '--file', join(dir, 'bars.mp4'), '--out', join(dir, 'bars-up.mov')], { timeout: 120_000 });
  const bs = nv12(join(dir, 'bars.mp4'), 2.5, 640, 360), bu = nv12(join(dir, 'bars-up.mov'), 2.5, W, H);
  let worst = 0;
  for (const nx of [0.3, 0.5, 0.72]) {
    const sx = Math.round(nx * 320), sy = Math.round(0.4 * 180), ux = Math.round(nx * 640), uy = Math.round(0.4 * 360);
    for (const c of [0, 1]) worst = Math.max(worst, Math.abs(bs.uv[(sy * 320 + sx) * 2 + c] - bu.uv[(uy * 640 + ux) * 2 + c]));
  }
  assert(worst <= 3, `colour within 3 of the source on saturated bars (worst ${worst})`);
  notes.push(`colour on bars within ${worst}`);

  // 5. Too large: a plain refusal and no file.
  const big = sh(native, ['upscale', '--file', fixture('vertical-1080x1920.mp4'), '--out', join(dir, 'big.mov')], { allowFail: true });
  assert(big.status !== 0 && /up to 1280x1280 pixels; this one is 1080x1920/.test(big.stdout) && !existsSync(join(dir, 'big.mov')), `refusal: ${big.stdout}`);

  // 5b. Which factors each size gets: the native answer equals the engine's rule (lowLatencyScales, unit-tested with
  // the same table), and the 4x model scaler takes sources up to 1920x1080, wider than tall.
  const TABLE = [[160, 90, []], [320, 180, [1.5, 2, 4]], [480, 270, [1.5, 2, 4]], [640, 360, [1.5, 2]], [720, 405, [2]], [960, 540, [1.5, 2]], [1280, 720, [1.5]], [360, 640, [1.5, 2]], [540, 960, [1.5, 2]], [1000, 1000, [1.5]]];
  let model = '';
  for (const [w, h, want] of TABLE) {
    const o = JSON.parse(sh(native, ['upscale', '--check', '--width', String(w), '--height', String(h)]).stdout.trim().split('\n').pop());
    assert(JSON.stringify(o.scales) === JSON.stringify(want), `${w}x${h}: native scales ${JSON.stringify(o.scales)}, rule ${JSON.stringify(want)}`);
    assert(o.large && o.large.supported && o.large.fits === true && o.large.maxWidth === 1920 && o.large.maxHeight === 1080, `${w}x${h} large: ${JSON.stringify(o.large)}`);
    model = o.large.model;
  }
  for (const [w, h, fits] of [[1920, 1080, true], [1921, 1080, false], [1080, 1920, false], [1440, 1080, true]]) {
    const o = JSON.parse(sh(native, ['upscale', '--check', '--width', String(w), '--height', String(h)]).stdout.trim().split('\n').pop());
    assert(o.large.fits === fits, `${w}x${h} fits the 4x scaler: ${o.large.fits}, want ${fits}`);
  }
  assert(model === 'ready', `this check needs the 4x model on this Mac (it reports "${model}"); run: director-native upscale --download-model`);
  const dl = JSON.parse(sh(native, ['upscale', '--download-model']).stdout.trim().split('\n').pop());
  assert(dl.model === 'ready', `--download-model with the model present: ${JSON.stringify(dl)}`);
  notes.push(`native factors match the rule for ${TABLE.length} sizes; 4x takes up to 1920x1080 wide; 4x model ${model}`);

  // 5c. 4x with the model: a 320x180 copy of the photo back to 1280x720, against the truth, bicubic and the
  // low-latency 4x (why 4x always uses the model).
  ff(['-i', join(dir, 'truth.mp4'), '-i', fixture('speech.wav'), '-map', '0:v', '-map', '1:a', '-vf', 'scale=320:180:flags=area', '-color_range', 'tv', '-c:v', 'h264_videotoolbox', '-b:v', '4M', '-c:a', 'aac', '-shortest', join(dir, 'tiny.mp4')]);
  ff(['-i', join(dir, 'tiny.mp4'), '-vf', 'scale=1280:720:flags=bicubic', '-color_range', 'tv', '-c:v', 'h264_videotoolbox', '-b:v', '40M', join(dir, 'bicubic4.mp4')]);
  const out4 = sh(native, ['upscale', '--file', join(dir, 'tiny.mp4'), '--out', join(dir, 'up4.mov'), '--scale', '4', '--engine', 'model'], { timeout: 300_000 }).stdout.trim().split('\n');
  const last4 = JSON.parse(out4[out4.length - 1]);
  sh(native, ['upscale', '--file', join(dir, 'tiny.mp4'), '--out', join(dir, 'up4fast.mov'), '--scale', '4', '--engine', 'fast'], { timeout: 120_000 });
  const tv = ffprobe(join(dir, 'tiny.mp4')).streams.find((x) => x.codec_type === 'video'), up4 = ffprobe(join(dir, 'up4.mov'));
  const u4v = up4.streams.find((x) => x.codec_type === 'video'), u4a = up4.streams.find((x) => x.codec_type === 'audio');
  assert(last4.scale === 4 && last4.width === W && last4.height === H && u4v.width === W && u4v.height === H, `4x size: ${JSON.stringify(last4)}`);
  assert(Number(u4v.nb_frames) === Number(tv.nb_frames) && last4.frames === Number(tv.nb_frames), `4x frames: ${u4v.nb_frames} of ${tv.nb_frames}`);
  assert(u4a && u4a.codec_name === 'aac', `4x audio copied: ${u4a?.codec_name}`);
  assert(out4.some((l) => /"progress"/.test(l)), '4x progress lines');
  const u4 = nv12(join(dir, 'up4.mov'), 1, W, H), b4 = nv12(join(dir, 'bicubic4.mp4'), 1, W, H), f4 = nv12(join(dir, 'up4fast.mov'), 1, W, H);
  const d4 = detail(u4.y, W), db4 = detail(b4.y, W), df4 = detail(f4.y, W);
  assert(d4 >= 1.5 * db4, `4x detail ${d4.toFixed(2)} is at least 1.5x bicubic ${db4.toFixed(2)}`);
  assert(d4 >= 0.8 * dt, `4x detail ${d4.toFixed(2)} is at least 0.8x the true frame ${dt.toFixed(2)}`);
  assert(d4 >= 1.3 * df4, `the model's 4x detail ${d4.toFixed(2)} is at least 1.3x the low-latency 4x ${df4.toFixed(2)}`);
  const p4 = psnr(u4.y, t.y);
  assert(p4 >= 38, `4x PSNR ${p4.toFixed(1)} dB against the true frame (need 38)`);
  assert(Math.abs(meanY(u4.y) - meanY(t.y)) < 2, `4x brightness kept: ${meanY(u4.y).toFixed(1)} vs ${meanY(t.y).toFixed(1)}`);
  notes.push(`4x 320x180 -> 1280x720: detail ${d4.toFixed(2)} vs bicubic ${db4.toFixed(2)}, low-latency 4x ${df4.toFixed(2)} and true ${dt.toFixed(2)}, PSNR ${p4.toFixed(1)} dB, ${u4v.nb_frames} frames, audio kept`);

  // 5d. 4x colour on saturated bars, and the 4x refusal.
  ff(['-i', fixture('cuts-720p.mp4'), '-vf', 'scale=320:180:flags=area', '-t', '3', '-c:v', 'h264_videotoolbox', '-b:v', '4M', join(dir, 'bars4.mp4')]);
  sh(native, ['upscale', '--file', join(dir, 'bars4.mp4'), '--out', join(dir, 'bars4-up.mov'), '--scale', '4', '--engine', 'model'], { timeout: 300_000 });
  const cs = nv12(join(dir, 'bars4.mp4'), 2.5, 320, 180), cu = nv12(join(dir, 'bars4-up.mov'), 2.5, W, H);
  let worst4 = 0;
  for (const nx of [0.3, 0.5, 0.72]) {
    const sx = Math.round(nx * 160), sy = Math.round(0.4 * 90), ux = Math.round(nx * 640), uy = Math.round(0.4 * 360);
    for (const c of [0, 1]) worst4 = Math.max(worst4, Math.abs(cs.uv[(sy * 160 + sx) * 2 + c] - cu.uv[(uy * 640 + ux) * 2 + c]));
  }
  assert(worst4 <= 3, `4x colour within 3 of the source on saturated bars (worst ${worst4})`);
  const big4 = sh(native, ['upscale', '--file', fixture('vertical-1080x1920.mp4'), '--out', join(dir, 'big4.mov'), '--scale', '4'], { allowFail: true });
  assert(big4.status !== 0 && /the 4x upscaler takes video up to 1920x1080 pixels \(wider than tall, or square\); this one is 1080x1920/.test(big4.stdout) && !existsSync(join(dir, 'big4.mov')), `4x refusal: ${big4.stdout}`);
  notes.push(`4x colour on bars within ${worst4}; 1080x1920 refused plainly at 4x`);

  // 6. The app.
  const { app, win } = await launchEditor({ preset: 'vertical-1080', env: { DIRECTOR_FAKE_UPSCALE_MODEL: 'download' } });
  try {
    const [small, large] = await win.evaluate(async (p) => (await globalThis.__directorLibrary.importPaths(p)).map((m) => m.id), [join(dir, 'small.mp4'), fixture('vertical-1080x1920.mp4')]);
    await addToTimeline(win, small, 0, 'camera');
    await addToTimeline(win, large, 0, 'broll');
    const doc = () => win.evaluate(() => globalThis.__directorProject().doc);
    const d0 = await doc();
    const smallClip = d0.lanes.find((l) => l.kind === 'camera').clips[0], largeClip = d0.lanes.find((l) => l.kind === 'broll').clips[0];
    await win.evaluate((id) => globalThis.__directorEditCmd.setEdit({ selection: [id] }), largeClip.id);
    await win.waitForSelector('[data-testid="upscale"]');
    // While the size is being asked about the button is disabled and says so; then it gives the reason.
    await win.waitForFunction(() => !/^Checking/.test(document.querySelector('[data-testid="upscale"]')?.getAttribute('title') ?? 'Checking'));
    assert(await win.isDisabled('[data-testid="upscale"]'), 'Upscale is disabled on a 1080x1920 clip');
    const why = await win.getAttribute('[data-testid="upscale"]', 'title');
    assert(/up to 1280 px on its longest side, or up to 1920x1080 \(wider than tall\) at 4x; this clip is 1080x1920/.test(why ?? ''), `reason: ${why}`);

    // An agent never downloads without being told to: MODEL_NEEDED, and nothing changes.
    const { client } = await mcpConnect(win, { name: 'upscale-check' });
    await call(win, 'agent:setMode', { mode: 'auto' });
    const needs = await tool(client, 'upscale', { clip: smallClip.id });
    assert(/MODEL_NEEDED/.test(JSON.stringify(needs)) && /download: true/.test(JSON.stringify(needs)) && /scale: 2/.test(JSON.stringify(needs)), `agent without download: ${JSON.stringify(needs).slice(0, 300)}`);
    assert((await doc()).lanes.flatMap((l) => l.clips).find((c) => c.id === smallClip.id).mediaId === smallClip.mediaId, 'MODEL_NEEDED changed the clip');

    // 640x360 shown at 5.33x: the button offers the download and 4x, with 2x now beside it.
    await win.evaluate((id) => globalThis.__directorEditCmd.setEdit({ selection: [id] }), smallClip.id);
    await win.waitForFunction(() => document.querySelector('[data-testid="upscale"]')?.textContent === 'Download and upscale 4x');
    const t4 = await win.getAttribute('[data-testid="upscale"]', 'title');
    assert(/one-time download from Apple/.test(t4 ?? '') && /2560x1440/.test(t4 ?? ''), `4x title: ${t4}`);
    assert((await win.textContent('[data-testid="upscale-now"]')) === 'Upscale 2x now' && !(await win.isDisabled('[data-testid="upscale-now"]')), 'Upscale 2x now is offered');
    await win.click('[data-testid="upscale-now"]');
    await win.waitForFunction(() => globalThis.__directorProject().undoLabel === 'Upscale 2x', null, { timeout: 120_000 });
    const d1 = await doc();
    const c1 = d1.lanes.flatMap((l) => l.clips).find((c) => c.id === smallClip.id);
    const m1 = d1.media[c1.mediaId];
    assert(m1.width === W && m1.height === H && /upscaled 2x/.test(m1.name) && c1.start === smallClip.start && c1.in === smallClip.in && c1.out === smallClip.out, `swapped: ${m1.width}x${m1.height} ${m1.name}`);
    const toast = await win.evaluate(() => [...document.querySelectorAll('.toast')].map((x) => x.textContent).join(' | '));
    assert(/Upscaled to 1280x720/.test(toast) && /Undo/.test(toast), `toast: ${toast}`);
    await win.evaluate(() => globalThis.__directorUndo());
    const d2 = await doc();
    assert(d2.lanes.flatMap((l) => l.clips).find((c) => c.id === smallClip.id).mediaId === smallClip.mediaId, 'undo puts the original back');
    notes.push('app: disabled with the reason on 1080x1920, "Upscale 2x now" swaps to 1280x720 in one undo step, undo restores');

    // Download and upscale 4x: the button shows the download's progress, then the upscale's, then swaps to 2560x1440.
    await win.waitForFunction(() => document.querySelector('[data-testid="upscale"]')?.textContent === 'Download and upscale 4x');
    const labels = new Set();
    const watch = setInterval(() => { void win.textContent('[data-testid="upscale"]').then((x) => labels.add(x)).catch(() => undefined); }, 40);
    await win.click('[data-testid="upscale"]');
    await win.waitForFunction(() => globalThis.__directorProject().undoLabel === 'Upscale 4x', null, { timeout: 300_000 });
    clearInterval(watch);
    const seen = [...labels];
    assert(seen.some((x) => /^Downloading upscaler \d+%$/.test(x)) && seen.some((x) => /^Upscaling \d+%$/.test(x)), `button labels: ${JSON.stringify(seen)}`);
    const d3 = await doc();
    const c3 = d3.lanes.flatMap((l) => l.clips).find((c) => c.id === smallClip.id);
    assert(d3.media[c3.mediaId].width === 2560 && d3.media[c3.mediaId].height === 1440 && /upscaled 4x/.test(d3.media[c3.mediaId].name), `4x swap: ${JSON.stringify(d3.media[c3.mediaId])}`);
    const limits = await call(win, 'video:upscaleLimits', { width: 640, height: 360 });
    assert(limits.large.model === 'ready', `after the download the model is ${limits.large.model}`);
    await win.evaluate(() => globalThis.__directorUndo());
    await win.waitForFunction(() => document.querySelector('[data-testid="upscale"]')?.textContent === 'Upscale 4x' && !document.querySelector('[data-testid="upscale-now"]'));
    notes.push(`app: "Download and upscale 4x" showed ${seen.filter((x) => /%/.test(x)).length} progress labels, swapped to 2560x1440, then plain "Upscale 4x"`);

    // With the model here, the agent upscales 4x by itself; 2x on request; the large clip is refused with the reason.
    const r = await must(client, 'upscale', { clip: smallClip.id });
    assert(r.scale === 4 && r.width === 2560 && r.height === 1440 && r.downloaded === false, `agent: ${JSON.stringify(r)}`);
    await win.evaluate(() => globalThis.__directorUndo());
    const r2 = await must(client, 'upscale', { clip: smallClip.id, scale: 2 });
    assert(r2.scale === 2 && r2.width === W, `agent 2x: ${JSON.stringify(r2)}`);
    const bad = await tool(client, 'upscale', { clip: largeClip.id });
    assert(/TOO_LARGE/.test(JSON.stringify(bad)) && /1920x1080/.test(JSON.stringify(bad)), `agent refusal: ${JSON.stringify(bad).slice(0, 200)}`);
    await client.close();
    notes.push('MCP: MODEL_NEEDED before the download (nothing changed), 4x after it, 2x on request, the large clip refused');
  } finally { await app.close(); }
  return `${unit}; ${notes.join('; ')}`;
}
