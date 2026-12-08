import { describe, expect, it } from 'vitest';
import { findClip, planUpscale } from '@director/engine';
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

describe('planUpscale', () => {
  it('picks 2x when the frame enlarges the clip 1.75x or more, 1.5x below that', () => {
    expect(planUpscale(video(640, 360), landscape)).toMatchObject({ ok: true, scale: 2, width: 1280, height: 720, magnified: 3 });
    expect(planUpscale(video(1280, 720), landscape)).toMatchObject({ ok: true, scale: 1.5, width: 1920, height: 1080, magnified: 1.5 });
    // Cover in a vertical frame crops the sides, so a 1280x720 clip is shown at 2.67x.
    expect(planUpscale(video(1280, 720), vertical)).toMatchObject({ ok: true, scale: 2, magnified: 2.67 });
    // Contain fits the whole picture; the clip's own scale counts too.
    expect(planUpscale(video(1280, 720), vertical, { fit: 'contain', transform: { scale: { value: 1 } } } as never)).toMatchObject({ ok: false, code: 'SHARP_ENOUGH', magnified: 0.84 });
    expect(planUpscale(video(1280, 720), vertical, { fit: 'contain', transform: { scale: { value: 2 } } } as never)).toMatchObject({ ok: true, scale: 1.5, magnified: 1.69 });
  });

  it('says plainly why it cannot', () => {
    expect(planUpscale(video(1920, 1080), vertical)).toEqual({ ok: false, code: 'TOO_LARGE', magnified: 1.78, reason: 'This Mac upscales video up to 1280 px on its longest side; this clip is 1920x1080.' });
    expect(planUpscale(video(1280, 720), { width: 1280, height: 720 })).toMatchObject({ ok: false, code: 'SHARP_ENOUGH', reason: 'This clip already has enough pixels for the frame (1280x720 shown at 1x).' });
    expect(planUpscale(video(80, 60), landscape)).toMatchObject({ ok: false, code: 'TOO_SMALL' });
    expect(planUpscale({ kind: 'audio', hasVideo: false }, landscape)).toMatchObject({ ok: false, code: 'NOT_VIDEO', reason: 'Upscaling works on video clips.' });
  });
});

describe('upscale', () => {
  it('swaps a low-resolution clip to the upscaled copy as one undo step', async () => {
    const ctx = makeCtx();
    const before = JSON.stringify(ctx.getDoc());
    const d = await ok(ctx, 'upscale', { clip: 'clip_broll' });
    expect(d).toMatchObject({ scale: 2, width: 1920, height: 1080, from: '960x540' });
    const c = findClip(ctx.getDoc()!, 'clip_broll')!.clip;
    expect(ctx.getDoc()!.media[c.mediaId!]!.name).toBe('broll.mp4 (upscaled 2x)');
    ctx.history.undo();
    expect(JSON.stringify(ctx.getDoc())).toBe(before);
  });

  it('refuses large, non-video and already-sharp clips with the reason, and upscales a sharp one when asked for a scale', async () => {
    const ctx = makeCtx();
    const e1 = await fails(ctx, 'upscale', { clip: 'clip_camera' });
    expect([e1.code, e1.message]).toEqual(['TOO_LARGE', 'This Mac upscales video up to 1280 px on its longest side; this clip is 1920x1080.']);
    const e2 = await fails(ctx, 'upscale', { clip: 'clip_music' });
    expect(e2.code).toBe('NOT_VIDEO');
    await ok(ctx, 'upscale', { clip: 'clip_broll', scale: 2 });
    // Now 1920x1080: too large to upscale again.
    const e3 = await fails(ctx, 'upscale', { clip: 'clip_broll' });
    expect(e3.code).toBe('TOO_LARGE');
    const e4 = await fails(ctx, 'upscale', { clip: 'clip_broll', scale: 3 });
    expect(e4.code).toBe('INVALID_ARGS');
  });
});
