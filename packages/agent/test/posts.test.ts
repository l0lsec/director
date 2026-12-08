import { describe, expect, it } from 'vitest';
import { callTool } from '../src';
import { makeCtx, type TestCtx } from './fixture';

async function ok(ctx: TestCtx, name: string, args: Record<string, unknown>) {
  const r = await callTool(ctx, name, args);
  if (!r.ok) throw new Error(`${name}: ${r.error.message}`);
  return (r as { data: Record<string, unknown> }).data as Record<string, any>;
}
async function fails(ctx: TestCtx, name: string, args: Record<string, unknown>) {
  const r = await callTool(ctx, name, args);
  if (r.ok) throw new Error(`${name} should have failed: ${JSON.stringify(r.data)}`);
  return r.error;
}

describe('post results (ship and learn)', () => {
  it('lists the made shorts with their numbers and says how many more are needed', async () => {
    const d = await ok(makeCtx(), 'get_post_results', {});
    expect(d.posts.map((p: { id: string }) => p.id)).toEqual(['post_1', 'post_2', 'post_3', 'post_4', 'post_5', 'post_6']);
    expect(d.posts[1]).toMatchObject({ title: 'Three habits', views: 9000, likes: 450, platform: 'instagram', duration: 41, logged: true });
    expect(d.audience).toMatchObject({ ready: false, postsWithViews: 4, needed: 5, note: 'Log the views of 1 more posted shorts and find_moments starts ranking by what this audience watched.', learned: [] });
  });

  it('logs a post by id or exact title; the fifth makes the model ready, with the posts behind each effect', async () => {
    const ctx = makeCtx();
    const r = await ok(ctx, 'log_post_results', { post: 'why nobody saves', views: 30000, watchedPercent: 51, platform: 'tiktok' });
    expect(r.post).toMatchObject({ id: 'post_1', views: 30000, watchedPercent: 51, platform: 'tiktok', logged: true });
    expect(r.audience).toMatchObject({ ready: true, postsWithViews: 5, justBecameReady: true });
    expect(r.audience.learned).toEqual(expect.arrayContaining([expect.stringMatching(/^Opens with a question: \d+(\.\d)?x the views \(3 posts with it, 2 without\)$/)]));
    const d = await ok(ctx, 'get_post_results', {});
    const q = d.audience.learned.find((e: { trait: string }) => e.trait === 'Opens with a question');
    expect(q.points).toBeGreaterThan(0);
    expect(q.with).toEqual(['What would you do? (31000 views)', 'Why nobody saves (30000 views)', 'Would you take the deal? (28000 views)']);
    expect(q.without).toEqual(['Three habits (9000 views)', '5 apps I deleted (7000 views)']);
    const r2 = await ok(ctx, 'log_post_results', { post: 'post_2', likes: null });
    expect(r2.post.likes).toBeNull();
    expect(r2.audience.justBecameReady).toBe(false);
  });

  it('find_moments uses what the audience watched once it is ready', async () => {
    const ctx = makeCtx();
    const before = await ok(ctx, 'find_moments', { minLength: 5, maxLength: 20 });
    expect(before.audience).toMatch(/^Not yet ranked by audience results/);
    await ok(ctx, 'log_post_results', { post: 'post_1', views: 30000 });
    const after = await ok(ctx, 'find_moments', { minLength: 5, maxLength: 20 });
    expect(after.audience).toMatch(/^Ranked with what this brand's 5 posted shorts showed/);
    // The fixture's speech has no question opener, so no moment gains; the reasons still list every part.
    for (const m of after.moments) expect(m.score).toBeGreaterThanOrEqual(0);
  });

  it('refuses plainly: unknown post, nothing to log, bad numbers', async () => {
    const ctx = makeCtx();
    const e1 = await fails(ctx, 'log_post_results', { post: 'nope', views: 1 });
    expect([e1.code, e1.message]).toEqual(['POST_NOT_FOUND', 'No post "nope".']);
    const e2 = await fails(ctx, 'log_post_results', { post: 'post_1' });
    expect(e2.code).toBe('INVALID_ARGS');
    const e3 = await fails(ctx, 'log_post_results', { post: 'post_1', views: -5 });
    expect(e3.code).toBe('INVALID_ARGS');
    const e4 = await fails(ctx, 'log_post_results', { post: 'post_1', watchedPercent: 140 });
    expect(e4.code).toBe('INVALID_ARGS');
  });
});
