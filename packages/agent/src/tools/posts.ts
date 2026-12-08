import { z } from 'zod';
import { learnAudience, outcomesFromPosts, describeEffect, type AudienceModel } from '@director/analysis';
import { AgentError, defineAct, defineRead, type AgentContext, type ToolDef } from '../core';
import { sec } from '../units';

/** A post as the library stores it (only the fields agents see). */
interface PostRow { id: string; title: string; created: string; durationUs: number | null; views: number | null; likes: number | null; comments: number | null; shares: number | null; watchPct: number | null; platform: string | null; url: string | null; posted: string | null; logged: boolean; features?: { parts?: Array<{ label: string; points: number }> } }

function brandOf(ctx: AgentContext): string {
  const b = ctx.host.activeBrand?.();
  if (!b || !ctx.host.library) throw new AgentError('UNAVAILABLE', 'No brand is active in the library, so there are no results to read.', undefined);
  return b;
}
async function postsOf(ctx: AgentContext): Promise<{ brand: string; posts: PostRow[] }> {
  const brand = brandOf(ctx);
  return { brand, posts: (await ctx.host.library!('posts.list', brand)) as PostRow[] };
}

/** The learned model for the active brand, or null when there is no library or too few results. Never throws. */
export async function audienceOf(ctx: AgentContext): Promise<AudienceModel | null> {
  try { const { posts } = await postsOf(ctx); const m = learnAudience(outcomesFromPosts(posts)); return m.ready ? m : null; } catch { return null; }
}

const postView = (p: PostRow) => ({
  id: p.id, title: p.title, made: p.created.slice(0, 10), duration: p.durationUs != null ? sec(p.durationUs) : null,
  views: p.views, likes: p.likes, comments: p.comments, shares: p.shares, watchedPercent: p.watchPct, platform: p.platform, url: p.url, posted: p.posted, logged: p.logged,
});
const modelView = (m: AudienceModel) => ({
  ready: m.ready, postsWithViews: m.posts, needed: m.needed, typicalViews: m.typicalViews,
  ...(m.ready ? {} : { note: `Log the views of ${m.needed - m.posts} more posted shorts and find_moments starts ranking by what this audience watched.` }),
  learned: m.effects.map((e) => ({ trait: e.trait, points: e.points, viewsRatio: e.ratio, says: describeEffect(e), with: e.withPosts.map((p) => `${p.title} (${p.views} views)`), without: e.withoutPosts.map((p) => `${p.title} (${p.views} views)`) })),
});

export function postTools(): ToolDef[] {
  return [
    defineRead({
      name: 'get_post_results', title: 'How the shorts did', group: 'library',
      description: 'The shorts made for the active brand (newest first) with the numbers logged after posting them (views, likes, watched percent, platform), and what Director learned from them: with 5 or more posts that have views, each trait of a short (how it opens, how it ends, its length) gets points from how its posts did against the rest, and find_moments adds those as a "Your audience" part of each score. Every learned number lists the posts behind it.',
      input: {},
      examples: [{ args: {} }],
      run: async (ctx) => {
        const { posts } = await postsOf(ctx);
        return { posts: posts.map(postView), audience: modelView(learnAudience(outcomesFromPosts(posts))) };
      },
    }),
    defineAct({
      name: 'log_post_results', title: 'Log how a short did', group: 'library', mutates: true,
      description: 'Record the numbers of a posted short (from get_post_results, by id or its exact title): views, likes, comments, shares, watchedPercent (average percent watched), platform and url. Only what you pass changes; null clears a value. Director learns what this audience watches from the views of 5 or more posts.',
      input: {
        post: z.string().min(1).max(200).describe('The post id from get_post_results, or its exact title'),
        views: z.number().int().min(0).max(1e12).nullable().optional().describe('Views (plays) the post has'),
        likes: z.number().int().min(0).max(1e12).nullable().optional().describe('Likes'),
        comments: z.number().int().min(0).max(1e12).nullable().optional().describe('Comments'),
        shares: z.number().int().min(0).max(1e12).nullable().optional().describe('Shares or sends'),
        watchedPercent: z.number().min(0).max(100).nullable().optional().describe('Average percent of the short watched, 0 to 100'),
        platform: z.string().max(40).nullable().optional().describe('Where it was posted: instagram, tiktok, youtube, x or other'),
        url: z.string().max(2000).nullable().optional().describe('Link to the post'),
      },
      examples: [{ args: { post: 'post_1', views: 12400, likes: 830, watchedPercent: 46, platform: 'instagram' } }],
      describe: (a) => `Log results for ${a.post}${a.views != null ? ` (${a.views} views)` : ''}`,
      run: async (ctx, a) => {
        const { brand, posts } = await postsOf(ctx);
        const byTitle = posts.filter((p) => p.title.toLowerCase() === a.post.toLowerCase());
        const hit = posts.find((p) => p.id === a.post) ?? (byTitle.length === 1 ? byTitle[0] : undefined);
        if (!hit) throw new AgentError(byTitle.length > 1 ? 'AMBIGUOUS' : 'POST_NOT_FOUND', byTitle.length > 1 ? `${byTitle.length} posts are titled "${a.post}".` : `No post "${a.post}".`, 'get_post_results lists the posts with their ids.');
        const patch = { views: a.views, likes: a.likes, comments: a.comments, shares: a.shares, watchPct: a.watchedPercent, platform: a.platform, url: a.url };
        const set = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
        if (!Object.keys(set).length) throw new AgentError('INVALID_ARGS', 'Pass at least one number to log (views, likes, comments, shares, watchedPercent) or the platform or url.', undefined);
        const before = learnAudience(outcomesFromPosts(posts));
        const updated = (await ctx.host.library!('posts.update', brand, hit.id, set)) as PostRow;
        const after = learnAudience(outcomesFromPosts((await ctx.host.library!('posts.list', brand)) as PostRow[]));
        return { post: postView(updated), audience: { ready: after.ready, postsWithViews: after.posts, needed: after.needed, justBecameReady: !before.ready && after.ready, learned: after.effects.map(describeEffect) } };
      },
    }),
  ];
}
