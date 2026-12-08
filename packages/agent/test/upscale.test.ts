import { describe, expect, it } from 'vitest';
import { findClip, lowLatencyScales, planUpscale, type UpscaleOptions } from '@director/engine';
import { callTool } from '../src';
import { makeCtx, type TestCtx } from './fixture';

async function ok(ctx: TestCtx, name: string, args: Record<string, unknown>) {
  const r = await callTool(ctx, name, args);
  if (!r.ok) throw new Error(`${name}: ${r.error.message}`);
  return (r as { data: Record<string, unknown> }).data;
}
async function fails(ctx: TestCtx, name: string, args: Record<string, unknown>) {
  const r = await callTool(ctx, name, args);
  if (r.ok) throw new Error(`${name} should have failed: ${JSON.stringify(r.data)}`);
  return r.error;
}
const vertical = { width: 1080, height: 1920 }, landscape = { width: 1920, height: 1080 };
const video = (width: number, height: number) => ({ kind: 'video' as const, width, height, hasVideo: true });
/** What a Mac with the 4x model reports for a size (the low-latency rule, 4x up to 1920x1080). */
const mac = (w: number, h: number, model: 'ready' | 'download' = 'ready'): UpscaleOptions => ({ scales: lowLatencyScales(w, h), large: { fits: w <= 1920 && h <= 1080, model } });

describe('lowLatencyScales', () => {
  it('matches what the low-latency scaler reports: sources 96 to 1280 px, results at most 1920 px a side, whole pixels', () => {
    // Measured from VTLowLatencySuperResolutionScalerConfiguration.supportedScaleFactors on macOS 26.
    const measured: Array<[number, number, number[]]> = [
      [160, 90, []], [320, 180, [1.5, 2, 4]], [480, 270, [1.5, 2, 4]], [640, 360, [1.5, 2]], [720, 405, [2]], [960, 540, [1.5, 2]],
      [1280, 720, [1.5]], [360, 640, [1.5, 2]], [540, 960, [1.5, 2]], [100, 100, [1.5, 2, 4]], [96, 96, [1.5, 2, 4]], [1000, 1000, [1.5]],
    ];
    for (const [w, h, s] of measured) expect([w, h, lowLatencyScales(w, h)]).toEqual([w, h, s]);
  });
});

describe('planUpscale', () => {
  it('takes the smallest factor that leaves at most a 1.17x stretch, within what the size allows', () => {
    // Without the 4x model scaler: 2x from 1.75x.
    expect(planUpscale(video(640, 360), landscape)).toMatchObject({ ok: true, scale: 2, width: 1280, height: 720, magnified: 3, engine: 'fast', needsModel: false });
    expect(planUpscale(video(1280, 720), landscape)).toMatchObject({ ok: true, scale: 1.5, width: 1920, height: 1080, magnified: 1.5 });
    // 1280x720 shown at 2.67x in a vertical frame: the low-latency scaler only takes 1.5x at that size (0.1.4 asked
    // for 2x and the scaler refused); with the model, 4x.
    expect(planUpscale(video(1280, 720), vertical)).toMatchObject({ ok: true, scale: 1.5, magnified: 2.67 });
    expect(planUpscale(video(1280, 720), vertical, undefined, mac(1280, 720))).toMatchObject({ ok: true, scale: 4, width: 5120, height: 2880, engine: 'model', needsModel: false });
    // 640x360 at 3x: 4x with the model, and it says when the model still has to be downloaded.
    expect(planUpscale(video(640, 360), landscape, undefined, mac(640, 360))).toMatchObject({ ok: true, scale: 4, needsModel: false, scales: [1.5, 2, 4] });
    expect(planUpscale(video(640, 360), landscape, undefined, mac(640, 360, 'download'))).toMatchObject({ ok: true, scale: 4, needsModel: true });
    // 2.33x and below stays at 2x; 1.75x is the 2x line, as before.
    expect(planUpscale(video(830, 467), landscape, undefined, mac(830, 467))).toMatchObject({ scale: 2, magnified: 2.31 });
    expect(planUpscale(video(820, 460), landscape, undefined, mac(820, 460))).toMatchObject({ scale: 4, magnified: 2.35 });
    expect(planUpscale(video(960, 540), landscape, undefined, mac(960, 540))).toMatchObject({ scale: 2, magnified: 2 });
    expect(planUpscale(video(1000, 562), landscape, undefined, mac(1000, 562))).toMatchObject({ scale: 1.5, magnified: 1.92 }); // 2x would be 2000 px wide
    expect(planUpscale(video(1100, 620), landscape, undefined, mac(1100, 620))).toMatchObject({ scale: 1.5, magnified: 1.75 });
    // Contain fits the whole picture; the clip's own scale counts too.
    expect(planUpscale(video(1280, 720), vertical, { fit: 'contain', transform: { scale: { value: 1 } } } as never)).toMatchObject({ ok: false, code: 'SHARP_ENOUGH', magnified: 0.84 });
    expect(planUpscale(video(1280, 720), vertical, { fit: 'contain', transform: { scale: { value: 2 } } } as never)).toMatchObject({ ok: true, scale: 1.5, magnified: 1.69 });
    // Sources the low-latency scaler cannot take at all: the model takes them up to 1920x1080, and tiny ones.
    expect(planUpscale(video(1600, 900), vertical, undefined, mac(1600, 900))).toMatchObject({ ok: true, scale: 4, scales: [4] });
    expect(planUpscale(video(80, 60), landscape, undefined, mac(80, 60))).toMatchObject({ ok: true, scale: 4 });
  });

  it('honours an asked-for factor only when this Mac takes it for the size', () => {
    expect(planUpscale(video(1280, 720), { width: 1280, height: 720 }, undefined, mac(1280, 720), 1.5)).toMatchObject({ ok: true, scale: 1.5 });
    expect(planUpscale(video(1280, 720), vertical, undefined, mac(1280, 720), 2)).toEqual({ ok: false, code: 'UNSUPPORTED_SCALE', magnified: 2.67, scales: [1.5, 4], reason: 'A 1280x720 clip can be upscaled 1.5x or 4x on this Mac, not 2x.' });
    expect(planUpscale(video(640, 360), landscape, undefined, {}, 4)).toMatchObject({ ok: false, code: 'UNSUPPORTED_SCALE', reason: 'A 640x360 clip can be upscaled 1.5x or 2x on this Mac, not 4x.' });
  });

  it('says plainly why it cannot', () => {
    expect(planUpscale(video(1920, 1080), vertical)).toEqual({ ok: false, code: 'TOO_LARGE', magnified: 1.78, reason: 'This Mac upscales video up to 1280 px on its longest side; this clip is 1920x1080.' });
    expect(planUpscale(video(1080, 1920), landscape, undefined, mac(1080, 1920))).toEqual({ ok: false, code: 'TOO_LARGE', magnified: 1.78, reason: 'This Mac upscales video up to 1280 px on its longest side, or up to 1920x1080 (wider than tall) at 4x; this clip is 1080x1920.' });
    // 1920x1080 shown at 1.78x: only 4x would fit, and an 8K copy is more than the frame needs; asked for, it is made.
    expect(planUpscale(video(1920, 1080), vertical, undefined, mac(1920, 1080))).toEqual({ ok: false, code: 'TOO_LARGE', magnified: 1.78, scales: [4], reason: 'This Mac upscales video up to 1280 px on its longest side; at 1920x1080 only 4x fits, which is more than this frame needs (it shows the clip at 1.78x).' });
    expect(planUpscale(video(1920, 1080), vertical, undefined, mac(1920, 1080), 4)).toMatchObject({ ok: true, scale: 4, width: 7680, height: 4320 });
    expect(planUpscale(video(1280, 720), { width: 1280, height: 720 }, undefined, mac(1280, 720))).toMatchObject({ ok: false, code: 'SHARP_ENOUGH', reason: 'This clip already has enough pixels for the frame (1280x720 shown at 1x).' });
    expect(planUpscale(video(80, 60), landscape)).toMatchObject({ ok: false, code: 'TOO_SMALL', reason: 'This clip is 80x60; the upscaler needs at least 96 px on each side.' });
    expect(planUpscale({ kind: 'audio', hasVideo: false }, landscape)).toMatchObject({ ok: false, code: 'NOT_VIDEO', reason: 'Upscaling works on video clips.' });
  });
});

describe('upscale', () => {
  it('swaps a low-resolution clip to the upscaled copy as one undo step', async () => {
    const ctx = makeCtx(undefined, { upscaleModel: 'ready' });
    const before = JSON.stringify(ctx.getDoc());
    // 960x540 b-roll shown at 3.56x in the vertical frame: 4x with the model.
    const d = await ok(ctx, 'upscale', { clip: 'clip_broll' });
    expect(d).toMatchObject({ scale: 4, width: 3840, height: 2160, from: '960x540', downloaded: false });
    const c = findClip(ctx.getDoc()!, 'clip_broll')!.clip;
    expect(ctx.getDoc()!.media[c.mediaId!]!.name).toBe('broll.mp4 (upscaled 4x)');
    ctx.history.undo();
    expect(JSON.stringify(ctx.getDoc())).toBe(before);
  });

  it('never downloads the 4x model unless asked: MODEL_NEEDED says what to do, and download: true does it', async () => {
    const ctx = makeCtx();
    const before = JSON.stringify(ctx.getDoc());
    const e = await fails(ctx, 'upscale', { clip: 'clip_broll' });
    expect([e.code, e.message]).toEqual(['MODEL_NEEDED', 'The 4x upscaler needs a one-time model download from Apple before it can run.']);
    expect(e.hint).toBe('Ask the person whether to download it; if they agree, call upscale again with download: true. Or pass scale: 2 to upscale 2x now with nothing to download.');
    expect(JSON.stringify(ctx.getDoc())).toBe(before);
    expect(ctx.upscaler.downloads).toBe(0);
    // 2x now, no download.
    expect(await ok(ctx, 'upscale', { clip: 'clip_broll', scale: 2 })).toMatchObject({ scale: 2, width: 1920, height: 1080, downloaded: false });
    ctx.history.undo();
    // The person agreed: one download, then 4x; the proposal says it downloads.
    expect(await ok(ctx, 'upscale', { clip: 'clip_broll', download: true })).toMatchObject({ scale: 4, width: 3840, downloaded: true });
    expect(ctx.upscaler.downloads).toBe(1);
    expect(ctx.approvals.at(-1)!.summary).toBe('Upscale (downloads the 4x upscaler)');
  });

  it('refuses large, non-video and unsupported requests with the reason, and upscales a sharp one when asked for a scale', async () => {
    const ctx = makeCtx(undefined, { upscaleModel: 'ready' });
    const e1 = await fails(ctx, 'upscale', { clip: 'clip_camera' });
    expect([e1.code, e1.message]).toEqual(['TOO_LARGE', 'This Mac upscales video up to 1280 px on its longest side; at 1920x1080 only 4x fits, which is more than this frame needs (it shows the clip at 1.78x).']);
    const e2 = await fails(ctx, 'upscale', { clip: 'clip_music' });
    expect(e2.code).toBe('NOT_VIDEO');
    await ok(ctx, 'upscale', { clip: 'clip_broll', scale: 2 });
    // Now 1920x1080 and shown at 1.78x: not again by itself, but 4x when asked for.
    const e3 = await fails(ctx, 'upscale', { clip: 'clip_broll' });
    expect(e3.code).toBe('TOO_LARGE');
    expect(await ok(ctx, 'upscale', { clip: 'clip_broll', scale: 4 })).toMatchObject({ scale: 4, from: '1920x1080', width: 7680 });
    // 7680x4320 is too large for anything.
    const e5 = await fails(ctx, 'upscale', { clip: 'clip_broll', scale: 4 });
    expect([e5.code, e5.message]).toEqual(['TOO_LARGE', 'This Mac upscales video up to 1280 px on its longest side, or up to 1920x1080 (wider than tall) at 4x; this clip is 7680x4320.']);
    const e4 = await fails(ctx, 'upscale', { clip: 'clip_broll', scale: 3 });
    expect(e4.code).toBe('INVALID_ARGS');
  });
});
