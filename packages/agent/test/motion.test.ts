import { describe, expect, it } from 'vitest';
import { findClip, validateProject, type MotionSpec } from '@director/engine';
import { callTool } from '../src';
import { makeCtx, buildFixture, type TestCtx } from './fixture';
import { ASSISTANT_SYSTEM } from '@director/ai';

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
const motionOf = (ctx: TestCtx, id: string) => findClip(ctx.getDoc()!, id)!.clip.motion as MotionSpec;

describe('add_motion', () => {
  it('turns text into a stat on the graphics lane as one undo step', async () => {
    const ctx = makeCtx();
    const before = JSON.stringify(ctx.getDoc());
    const d = await ok(ctx, 'add_motion', { text: '73% of people never save', start: 10.5, duration: 3 });
    expect(d.applied).toBe(true);
    const id = (d.result as { clip: string }).clip;
    const loc = findClip(ctx.getDoc()!, id)!;
    expect([loc.lane.kind, loc.clip.kind, loc.clip.start, loc.clip.out]).toEqual(['graphics', 'motion', 10.5 * S, 3 * S]);
    expect(loc.clip.motion).toMatchObject({ type: 'stat', value: 73, suffix: '%', label: 'of people never save', panel: 'card', accent: '#f5b83d' });
    expect(loc.clip.name).toBe('Stat: 73% of people never save');
    expect(validateProject(ctx.getDoc())).toEqual([]);
    expect(ctx.approvals).toHaveLength(1);
    ctx.history.undo();
    expect(JSON.stringify(ctx.getDoc())).toBe(before);
  });

  it('takes a type and fields, and fields override what text says', async () => {
    const ctx = makeCtx();
    const d = await ok(ctx, 'add_motion', { type: 'bars', title: 'Spend', items: [{ text: 'Rent', value: 1400 }, { text: 'Food', value: 620 }], prefix: '$', start: 10, y: -300, accent: '#5fd1ff' });
    const id = (d.result as { clip: string }).clip;
    expect(motionOf(ctx, id)).toMatchObject({ type: 'bars', title: 'Spend', prefix: '$', accent: '#5fd1ff', items: [{ text: 'Rent', value: 1400 }, { text: 'Food', value: 620 }] });
    expect(findClip(ctx.getDoc()!, id)!.clip.transform.y.value).toBe(-300);
    const d2 = await ok(ctx, 'add_motion', { text: '73% of people never save', value: 81, start: 13 });
    expect(motionOf(ctx, (d2.result as { clip: string }).clip)).toMatchObject({ type: 'stat', value: 81, suffix: '%' });
    // A type that differs from what the text reads as keeps what fits: these lines become a list.
    const d3 = await ok(ctx, 'add_motion', { text: 'Idea -> Script -> Edit', type: 'list', items: [{ text: 'Idea' }, { text: 'Script' }], start: 0.2, lane: 'titles' });
    expect(motionOf(ctx, (d3.result as { clip: string }).clip)).toMatchObject({ type: 'list', items: [{ text: 'Idea' }, { text: 'Script' }] });
  });

  it('says plainly what is missing and changes nothing', async () => {
    const ctx = makeCtx();
    const before = JSON.stringify(ctx.getDoc());
    expect((await fails(ctx, 'add_motion', { start: 1 })).code).toBe('INVALID_ARGS');
    const e = await fails(ctx, 'add_motion', { type: 'bars', items: [{ text: 'Only one', value: 3 }], start: 1 });
    expect(e.code).toBe('INVALID_MOTION');
    expect(e.message).toBe('That bar chart cannot be drawn: bars take 2 to 6 items (it has 1).');
    expect(e.hint).toMatch(/Example text/);
    expect((await fails(ctx, 'add_motion', { type: 'stat', start: 1 })).message).toMatch(/needs a number/);
    expect(JSON.stringify(ctx.getDoc())).toBe(before);
  });

  it('warns when it lands on another clip on its lane', async () => {
    const ctx = makeCtx();
    const d = await ok(ctx, 'add_motion', { text: 'Overlap', start: 4.5, duration: 1 });
    expect(d.warning).toMatch(/overlapped 1 clip/);
  });
});

describe('update_motion and the read tools', () => {
  it('edits fields, or rebuilds from text keeping the look, as one undo step', async () => {
    const ctx = makeCtx();
    await ok(ctx, 'update_motion', { clip: 'clip_motion', value: 81, accent: '#5fd1ff', panel: 'none' });
    expect(motionOf(ctx, 'clip_motion')).toMatchObject({ type: 'stat', value: 81, accent: '#5fd1ff', panel: 'none' });
    expect(findClip(ctx.getDoc()!, 'clip_motion')!.clip.name).toMatch(/^Stat: 81%/);
    await ok(ctx, 'update_motion', { clip: 'clip_motion', text: 'Plan -> Build -> Ship' });
    expect(motionOf(ctx, 'clip_motion')).toMatchObject({ type: 'flow', accent: '#5fd1ff', panel: 'none', items: [{ text: 'Plan' }, { text: 'Build' }, { text: 'Ship' }] });
    ctx.history.undo();
    expect(motionOf(ctx, 'clip_motion')).toMatchObject({ type: 'stat', value: 81 });
  });

  it('refuses other clips and invalid edits', async () => {
    const ctx = makeCtx();
    expect((await fails(ctx, 'update_motion', { clip: 'clip_title', value: 3 })).code).toBe('NOT_MOTION');
    expect((await fails(ctx, 'update_motion', { clip: 'clip_motion', type: 'flow' })).message).toMatch(/flow takes 2 to 5 steps/);
  });

  it('get_timeline, get_clip and get_capabilities describe motion graphics', async () => {
    const ctx = makeCtx();
    const tl = await ok(ctx, 'get_timeline', {}) as { lanes: Array<{ clips: Array<{ id: string; kind: string; motion?: string }> }> };
    const c = tl.lanes.flatMap((l) => l.clips).find((x) => x.id === 'clip_motion')!;
    expect([c.kind, c.motion]).toEqual(['motion', 'stat: 73% of people never save']);
    const full = await ok(ctx, 'get_clip', { clip: 'clip_motion' }) as { clip: { motionSpec: MotionSpec } };
    expect(full.clip.motionSpec.type).toBe('stat');
    const caps = await ok(ctx, 'get_capabilities', { topic: 'motionGraphics' }) as { motionGraphics: Array<{ type: string }> };
    expect(caps.motionGraphics.map((g) => g.type)).toEqual(['stat', 'list', 'title', 'bars', 'flow']);
  });
});

describe('suggest_motion', () => {
  const S2 = 1_000_000;
  function withTalk(lines: string[]) {
    const doc = buildFixture();
    const words: Array<{ text: string; start: number; end: number }> = [];
    let t = 0.3 * S2;
    for (const line of lines) { for (const w of line.split(' ')) { words.push({ text: w, start: Math.round(t), end: Math.round(t + 0.3 * S2) }); t += 0.35 * S2; } t += 0.6 * S2; }
    doc.transcript = [{ mediaId: 'media_1', language: 'en', words }];
    return makeCtx(doc);
  }

  it('finds ideas in what was said, with add_motion arguments that place each one where it is said', async () => {
    const ctx = withTalk(['Here are 3 rules.', 'First, ship weekly.', 'Second, keep it short.', 'Third, end on a lesson.', '40% of viewers leave in 3 seconds.']);
    const d = await ok(ctx, 'suggest_motion', {}) as unknown as { ideas: Array<{ type: string; start: number; said: string; why: string; shows: string; addMotion: Record<string, unknown> }> };
    expect(d.ideas.map((i) => i.type)).toEqual(['list', 'stat']);
    const [list, stat] = d.ideas;
    expect(list!.addMotion).toEqual({ start: list!.start, type: 'list', title: 'Here are 3 rules', items: [{ text: 'Ship weekly' }, { text: 'Keep it short' }, { text: 'End on a lesson' }] });
    expect(stat!.why).toBe('Says a number: 40%');
    expect(stat!.shows).toBe('40% of viewers leave in 3 seconds');
    const before = JSON.stringify(ctx.getDoc());
    const r = await ok(ctx, 'add_motion', stat!.addMotion);
    const clip = findClip(ctx.getDoc()!, (r.result as { clip: string }).clip)!;
    expect([clip.lane.kind, clip.clip.motion!.type, clip.clip.motion!.value, clip.clip.motion!.suffix]).toEqual(['graphics', 'stat', 40, '%']);
    expect(Math.abs(clip.clip.start / S2 - stat!.start)).toBeLessThan(0.04);
    ctx.history.undo();
    expect(JSON.stringify(ctx.getDoc())).toBe(before);
  });

  it('narrows to a range, caps the count, and says so when nothing fits', async () => {
    const ctx = withTalk(['Here are 3 rules.', 'First, ship weekly.', 'Second, keep it short.', 'Third, end on a lesson.', '40% of viewers leave in 3 seconds.']);
    const late = await ok(ctx, 'suggest_motion', { from: 7 }) as unknown as { ideas: Array<{ type: string }> };
    expect(late.ideas.map((i) => i.type)).toEqual(['stat']);
    expect(((await ok(ctx, 'suggest_motion', { max: 1 })) as unknown as { ideas: unknown[] }).ideas).toHaveLength(1);
    const none = await ok(withTalk(['It was a quiet morning.', 'We made coffee.']), 'suggest_motion', {}) as unknown as { ideas: unknown[]; next: string };
    expect(none.ideas).toEqual([]);
    expect(none.next).toMatch(/^Nothing here reads as a number/);
  });

  it('is in the Assistant guidance', () => {
    expect(ASSISTANT_SYSTEM).toContain('suggest_motion finds motion graphics for those moments');
  });
});
