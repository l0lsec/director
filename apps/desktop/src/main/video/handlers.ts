import { existsSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { runJobOk, runNativeOk, ffmpegProgress, jobEvents } from '../jobs/runner';
import type { UpscaleLimits } from '../ipc/contract';
import { requireSidecar } from '../jobs/sidecars';
import { probeMedia } from '../jobs/probe';
import { quickHash, cacheDirFor } from '../media/importer';
import { mediaCacheRoot } from '../media/handlers';

export const videoHandlers = {
  /** Face boxes over time (Apple Vision), for auto reframe. */
  'video:faces': async (i: { path: string; every?: number; projectDir?: string }) => {
    const dir = cacheDirFor(mediaCacheRoot(i.projectDir), quickHash(i.path));
    const cache = join(dir, `faces-${i.every ?? 3}.json`);
    if (existsSync(cache)) return JSON.parse(readFileSync(cache, 'utf8'));
    const res = await runJobOk({ kind: 'faces', cmd: requireSidecar('director-native'), args: ['faces', '--file', i.path, '--every', String(i.every ?? 3)] });
    const track = res.stdout.trim().split('\n').map((l) => JSON.parse(l)).filter((o) => typeof o.t === 'number');
    (await import('node:fs')).writeFileSync(cache, JSON.stringify(track));
    return track as Array<{ t: number; faces: Array<{ x: number; y: number; w: number; h: number; c: number }> }>;
  },
  /**
   * Who is on screen and how their lips move (Apple Vision landmarks), plus the picture area inside any letterbox bars,
   * for speaker detection. Cached per file.
   */
  'video:speakers': async (i: { path: string; projectDir?: string }) => {
    const dir = cacheDirFor(mediaCacheRoot(i.projectDir), quickHash(i.path));
    const cache = join(dir, 'speakers-3.json');
    if (existsSync(cache)) return JSON.parse(readFileSync(cache, 'utf8'));
    const p = await probeMedia(i.path);
    const ff = requireSidecar('ffmpeg');
    // Letterbox: the most common crop over keyframes across the whole file.
    const crop = await runJobOk({ kind: 'cropdetect', cmd: ff, args: ['-hide_banner', '-skip_frame', 'nokey', '-i', i.path, '-an', '-vf', 'cropdetect=limit=24:round=2:reset=1', '-f', 'null', '-'] });
    const counts = new Map<string, number>();
    for (const m of crop.stderr.matchAll(/crop=(\d+):(\d+):(\d+):(\d+)/g)) counts.set(m[0], (counts.get(m[0]) ?? 0) + 1);
    const best = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0].match(/(\d+):(\d+):(\d+):(\d+)/);
    const W = p.video?.width ?? 1920, H = p.video?.height ?? 1080;
    let content = { x: 0, y: 0, w: 1, h: 1 };
    if (best) {
      const [cw = 0, ch = 0, cx = 0, cy = 0] = best.slice(1).map(Number);
      // Only trust a clear letterbox or pillarbox (bars at least 2% of the frame).
      if (cw * ch < W * H * 0.96 && cw > W * 0.3 && ch > H * 0.3) content = { x: cx / W, y: cy / H, w: cw / W, h: ch / H };
    }
    const res = await runJobOk({
      kind: 'speakers', cmd: requireSidecar('director-native'), args: ['faces', '--file', i.path, '--every', '3', '--mouth'],
      total: p.durationUs, parseProgress: (l) => { const m = l.match(/"t":([\d.]+)/); return m ? Number(m[1]) * 1e6 : null; },
    });
    const samples = res.stdout.trim().split('\n').map((l) => JSON.parse(l)).filter((o) => typeof o.t === 'number');
    const out = { content, samples };
    (await import('node:fs')).writeFileSync(cache, JSON.stringify(out));
    return out;
  },
  /** Person matte video (Apple Vision segmentation) for background removal. */
  'video:segment': async (i: { path: string; quality?: 'fast' | 'balanced' | 'accurate'; projectDir?: string }) => {
    const dir = cacheDirFor(mediaCacheRoot(i.projectDir), quickHash(i.path));
    const out = join(dir, `matte-${i.quality ?? 'balanced'}.mov`);
    if (!existsSync(out)) {
      const tmp = `${out}.tmp.mov`;
      await runJobOk({ kind: 'segment', cmd: requireSidecar('director-native'), args: ['segment', '--file', i.path, '--out', tmp, '--quality', i.quality ?? 'balanced'] });
      renameSync(tmp, out);
    }
    return out;
  },
  /**
   * A sharper copy at 1.5x or 2x (Apple's low-latency super resolution) or 4x (its model scaler, once its model is
   * downloaded); colour from a plain resize. Cached per file and scale.
   */
  'video:upscale': async (i: { path: string; scale: 2 | 1.5 | 4; projectDir?: string }) => {
    const dir = cacheDirFor(mediaCacheRoot(i.projectDir), quickHash(i.path));
    const out = join(dir, `upscaled-${i.scale}x.mov`);
    if (!existsSync(out)) {
      if (i.scale === 4 && fakeModel() === 'download') throw Object.assign(new Error("The 4x upscaler's model is not on this Mac yet; download it first (one time, from Apple)."), { code: 'JOB_FAILED' });
      const tmp = `${out}.tmp.mov`;
      await runNativeOk({
        kind: 'upscale', cmd: requireSidecar('director-native'), args: ['upscale', '--file', i.path, '--out', tmp, '--scale', String(i.scale), ...(i.scale === 4 ? ['--engine', 'model'] : [])],
        total: 1, parseProgress: (l) => { const m = l.match(/"progress":([\d.]+)/); return m ? Number(m[1]) : null; },
      });
      renameSync(tmp, out);
    }
    return { path: out, probe: await probeMedia(out), scale: i.scale };
  },
  /** What this Mac's upscalers take for a source of this size (640x360 when left out), and the 4x model's status. */
  'video:upscaleLimits': async (i: { width?: number; height?: number }): Promise<UpscaleLimits> => {
    const res = await runNativeOk({ kind: 'upscale-check', cmd: requireSidecar('director-native'), args: ['upscale', '--check', '--width', String(i.width ?? 640), '--height', String(i.height ?? 360)] });
    const o = JSON.parse(res.stdout.trim().split('\n').pop() ?? '{}') as Partial<Omit<UpscaleLimits, 'large'>> & { large?: Partial<UpscaleLimits['large']> };
    const l = o.large ?? {};
    const model = fakeModel() ?? l.model ?? 'unsupported';
    return {
      supported: !!o.supported, maxWidth: o.maxWidth ?? 0, maxHeight: o.maxHeight ?? 0, minWidth: o.minWidth ?? 0, minHeight: o.minHeight ?? 0, scales: Array.isArray(o.scales) ? o.scales : [],
      large: { supported: !!l.supported, fits: !!l.fits, model, downloaded: model === 'ready' ? 1 : fakeModel() ? fake.downloaded : l.downloaded ?? 0, maxWidth: l.maxWidth ?? 0, maxHeight: l.maxHeight ?? 0 },
    };
  },
  /** Download the 4x upscaler's model from Apple (one time). Only the person's click, or an agent they asked, starts it. */
  'video:upscaleModel': async (): Promise<{ model: 'ready' }> => {
    if (fakeModel()) return fakeDownload();
    await runNativeOk({ kind: 'upscale-model', cmd: requireSidecar('director-native'), args: ['upscale', '--download-model'], total: 1, parseProgress: (l) => { const m = l.match(/"progress":([\d.]+)/); return m ? Number(m[1]) : null; } });
    return { model: 'ready' };
  },
  /** Two-pass vidstab stabilization into a new file. */
  'video:stabilize': async (i: { path: string; smoothing?: number; projectDir?: string }) => {
    const dir = cacheDirFor(mediaCacheRoot(i.projectDir), quickHash(i.path));
    const out = join(dir, `stabilized-${i.smoothing ?? 15}.mp4`);
    if (existsSync(out)) return { path: out, probe: await probeMedia(out) };
    const trf = join(dir, 'transforms.trf');
    const p = await probeMedia(i.path);
    const ff = requireSidecar('ffmpeg');
    await runJobOk({ kind: 'stabilize-detect', cmd: ff, total: p.durationUs, parseProgress: ffmpegProgress, args: ['-v', 'error', '-y', '-progress', 'pipe:1', '-i', i.path, '-vf', `vidstabdetect=shakiness=8:accuracy=15:result=${trf}`, '-f', 'null', '-'] });
    const tmp = `${out}.tmp.mp4`;
    await runJobOk({ kind: 'stabilize', cmd: ff, total: p.durationUs, parseProgress: ffmpegProgress, args: ['-v', 'error', '-y', '-progress', 'pipe:1', '-i', i.path, '-vf', `vidstabtransform=input=${trf}:smoothing=${i.smoothing ?? 15}:zoom=3:optzoom=0,unsharp=5:5:0.6:3:3:0.4`, '-c:v', 'h264_videotoolbox', '-b:v', '20M', '-c:a', 'copy', tmp] });
    renameSync(tmp, out);
    return { path: out, probe: await probeMedia(out) };
  },
};

// Test runs on a Mac that already has the 4x model can still walk the download flow: DIRECTOR_FAKE_UPSCALE_MODEL=download
// (with DIRECTOR_TEST=1) reports the model as missing until video:upscaleModel runs a short stand-in download that
// reports progress like the real one. Upscaling itself always runs the real native scaler.
const fake = { model: process.env.DIRECTOR_TEST === '1' && process.env.DIRECTOR_FAKE_UPSCALE_MODEL === 'download' ? ('download' as const) : null as 'download' | 'downloading' | 'ready' | null, downloaded: 0 };
function fakeModel(): 'download' | 'downloading' | null { return fake.model === 'download' || fake.model === 'downloading' ? fake.model : null; }
async function fakeDownload(): Promise<{ model: 'ready' }> {
  const id = `fake-model-${Date.now()}`;
  fake.model = 'downloading';
  jobEvents.emit('start', { id, kind: 'upscale-model' });
  for (let i = 1; i <= 10; i++) {
    await new Promise((r) => setTimeout(r, 120));
    fake.downloaded = i / 10;
    jobEvents.emit('progress', { id, kind: 'upscale-model', units: i / 10, ratio: i / 10 });
  }
  fake.model = 'ready';
  jobEvents.emit('done', { id, kind: 'upscale-model', code: 0, cancelled: false });
  return { model: 'ready' };
}
