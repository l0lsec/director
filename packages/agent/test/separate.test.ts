import { describe, expect, it } from 'vitest';
import { findClip, validateProject } from '@director/engine';
import { callTool } from '../src';
import { makeCtx, type TestCtx } from './fixture';

const S = 1_000_000;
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

describe('separate_audio', () => {
  it('mutes the clip and puts the voice and the rest in sync on free Voice and Music lanes, as one undo step', async () => {
    const ctx = makeCtx();
    const before = JSON.stringify(ctx.getDoc());
    const d = await ok(ctx, 'separate_audio', { clip: 'clip_camera', restDb: -18 });
    const r = d as unknown as { voiceClip: string; restClip: string; restDb: number };
    const doc = ctx.getDoc()!;
    const cam = findClip(doc, 'clip_camera')!.clip;
    const v = findClip(doc, r.voiceClip)!, m = findClip(doc, r.restClip)!;
    expect(cam.audio!.muted).toBe(true);
    expect([v.lane.kind, m.lane.kind]).toEqual(['voice', 'music']);
    // The fixture's Music lane is busy from 0 to 20 s, so the rest gets a new Music lane; the Voice lane is free at 16 s.
    expect(v.lane.id).toBe('lane_voice');
    expect(m.lane.id).not.toBe('lane_music');
    expect(m.lane.name).toBe('Music 2');
    for (const x of [v.clip, m.clip]) {
      expect([x.start, x.in, x.out, x.linkGroup]).toEqual([cam.start, cam.in, cam.out, cam.linkGroup]);
      expect(x.audio!.muted).toBe(false);
    }
    expect(cam.linkGroup).toBeTruthy();
    expect(m.clip.audio!.gainDb.value).toBe(-18);
    expect(v.clip.audio!.gainDb.value).toBe(0);
    expect(doc.media[v.clip.mediaId!]!.role).toBe('mic');
    expect(doc.media[m.clip.mediaId!]!.role).toBe('music');
    expect(validateProject(doc)).toEqual([]);
    ctx.history.undo();
    expect(JSON.stringify(ctx.getDoc())).toBe(before);
  });

  it('replaces the earlier parts when the same clip is separated again', async () => {
    const ctx = makeCtx();
    const a = (await ok(ctx, 'separate_audio', { clip: 'clip_camera' })) as unknown as { voiceClip: string; restClip: string };
    const b = (await ok(ctx, 'separate_audio', { clip: 'clip_camera', restDb: 0 })) as unknown as { voiceClip: string; restClip: string; restDb: number };
    const doc = ctx.getDoc()!;
    expect(findClip(doc, a.voiceClip)).toBeFalsy();
    expect(findClip(doc, a.restClip)).toBeFalsy();
    const stems = doc.lanes.flatMap((l) => l.clips).filter((c) => (c.meta as { stemOf?: string } | undefined)?.stemOf === 'clip_camera');
    expect(stems).toHaveLength(2);
    expect(findClip(doc, b.restClip)!.clip.audio!.gainDb.value).toBe(0);
    // The same lanes are reused: no third Music lane.
    expect(doc.lanes.filter((l) => l.kind === 'music')).toHaveLength(2);
  });

  it('adds a new Voice lane when the Voice lane is busy at that time', async () => {
    const ctx = makeCtx();
    const r = (await ok(ctx, 'separate_audio', { clip: 'clip_video' })) as unknown as { voiceClip: string };
    const v = findClip(ctx.getDoc()!, r.voiceClip)!;
    expect(v.lane.kind).toBe('voice');
    expect(v.lane.id).not.toBe('lane_voice');
    expect(v.clip.start).toBe(13 * S);
  });

  it('refuses clips without sound and the separated parts themselves, plainly, changing nothing', async () => {
    const ctx = makeCtx();
    const before = JSON.stringify(ctx.getDoc());
    const e1 = await fails(ctx, 'separate_audio', { clip: 'clip_broll' });
    expect([e1.code, e1.message]).toEqual(['NO_AUDIO', 'That clip has no sound to separate.']);
    const e2 = await fails(ctx, 'separate_audio', { clip: 'clip_title' });
    expect(e2.code).toBe('NOT_MEDIA');
    expect(JSON.stringify(ctx.getDoc())).toBe(before);
    const r = (await ok(ctx, 'separate_audio', { clip: 'clip_camera' })) as unknown as { voiceClip: string };
    const e3 = await fails(ctx, 'separate_audio', { clip: r.voiceClip });
    expect(e3.code).toBe('ALREADY_SEPARATED');
    const e4 = await fails(ctx, 'separate_audio', { clip: 'clip_camera', restDb: -90 });
    expect(e4.code).toBe('INVALID_ARGS');
  });
});
