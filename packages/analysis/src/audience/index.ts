import type { ScorePart } from '../moments';

/**
 * Ship and learn: how a creator's posted shorts did, set against what each short was (the traits behind its
 * moment score and its length), so the next moments are ranked by what this audience actually watched.
 * Pure. Views are compared on a log scale (a 2x difference counts the same at 1,000 views as at 100,000).
 */

/** A posted short: its views and the score parts it was made with. */
export interface PostOutcome { id: string; title: string; views: number | null; parts: ScorePart[]; durationSec: number | null }

/** One trait and how the posts with it did against those without. */
export interface AudienceEffect {
  trait: string;
  /** Points this trait adds to (or takes from) a moment's score, -10 to 10. */
  points: number;
  /** Typical views with the trait over typical views without (geometric means). */
  ratio: number;
  /** The posts behind it, so the number can be checked. */
  withPosts: Array<{ id: string; title: string; views: number }>;
  withoutPosts: Array<{ id: string; title: string; views: number }>;
}

export interface AudienceModel {
  /** Posts with a view count. */
  posts: number;
  /** How many posts the model needs before it changes scores (AUDIENCE_MIN_POSTS). */
  needed: number;
  ready: boolean;
  /** Typical views across the logged posts (geometric mean), or null with none. */
  typicalViews: number | null;
  /** Strongest first (by size of the effect). */
  effects: AudienceEffect[];
  /** The logged posts and their traits, which moments are compared with. */
  samples: Array<{ id: string; title: string; views: number; traits: string[] }>;
}

export const AUDIENCE_MIN_POSTS = 5;
export const AUDIENCE_LABEL = 'Your audience';

/** The trait a score part stands for: its label without the quoted example ("Opens with a strong line"). */
export const traitOf = (label: string) => label.replace(/\s*\([^)]*\)\s*$/, '').trim();

/** A length bucket, so short and long clips can be told apart. */
export function lengthTrait(durationSec: number | null): string | null {
  if (durationSec == null || !Number.isFinite(durationSec)) return null;
  return durationSec < 30 ? 'Under 30 s long' : durationSec < 60 ? '30 to 60 s long' : '60 s or longer';
}

export function traitsOf(parts: ScorePart[], durationSec: number | null): string[] {
  const t = new Set(parts.filter((p) => traitOf(p.label) !== AUDIENCE_LABEL).map((p) => traitOf(p.label)));
  const len = lengthTrait(durationSec);
  if (len) t.add(len);
  return [...t];
}

const geo = (xs: number[]) => Math.exp(xs.reduce((s, v) => s + Math.log(v + 1), 0) / xs.length) - 1;

/**
 * Learn from posted results. A trait gets an effect when at least two logged posts have it and two do not:
 * the log2 ratio of their typical views, scaled to points and shrunk while there are few posts on either side.
 */
export function learnAudience(posts: PostOutcome[]): AudienceModel {
  const logged = posts.filter((p): p is PostOutcome & { views: number } => p.views != null && Number.isFinite(p.views) && p.views >= 0);
  const model: AudienceModel = {
    posts: logged.length, needed: AUDIENCE_MIN_POSTS, ready: logged.length >= AUDIENCE_MIN_POSTS, typicalViews: logged.length ? Math.round(geo(logged.map((p) => p.views))) : null, effects: [],
    samples: logged.map((p) => ({ id: p.id, title: p.title, views: p.views, traits: traitsOf(p.parts, p.durationSec) })),
  };
  if (!model.ready) return model;
  const traits = new Map<string, Set<string>>();
  for (const p of logged) for (const t of traitsOf(p.parts, p.durationSec)) { if (!traits.has(t)) traits.set(t, new Set()); traits.get(t)!.add(p.id); }
  const view = (p: PostOutcome & { views: number }) => ({ id: p.id, title: p.title, views: p.views });
  for (const [trait, ids] of traits) {
    const w = logged.filter((p) => ids.has(p.id)), wo = logged.filter((p) => !ids.has(p.id));
    if (w.length < 2 || wo.length < 2) continue;
    const ratio = (geo(w.map((p) => p.views)) + 1) / (geo(wo.map((p) => p.views)) + 1);
    const k = (w.length * wo.length) / (w.length + wo.length);
    const points = Math.max(-10, Math.min(10, Math.round(6 * Math.log2(ratio) * (k / (k + 1.5)))));
    if (!points) continue;
    model.effects.push({ trait, points, ratio: Math.round(ratio * 100) / 100, withPosts: w.map(view).sort((a, b) => b.views - a.views), withoutPosts: wo.map(view).sort((a, b) => b.views - a.views) });
  }
  model.effects.sort((a, b) => Math.abs(b.points) - Math.abs(a.points) || a.trait.localeCompare(b.trait));
  return model;
}

const times = (r: number) => `${r >= 10 ? Math.round(r) : Math.round(r * 10) / 10}x`;

/** "Opens with a question: 2.1x the views (4 posts with it, 3 without)" */
export function describeEffect(e: AudienceEffect): string {
  return `${e.trait}: ${times(e.ratio)} the views (${e.withPosts.length} post${e.withPosts.length === 1 ? '' : 's'} with it, ${e.withoutPosts.length} without)`;
}

/** How alike two shorts are: shared traits over all their traits (0 to 1). */
export function similarity(a: string[], b: string[]): number {
  const A = new Set(a), B = new Set(b);
  let both = 0;
  for (const t of A) if (B.has(t)) both++;
  const any = A.size + B.size - both;
  return any ? both / any : 0;
}

const short = (t: string) => (t.length > 28 ? `${t.slice(0, 27).trimEnd()}...` : t);
const k = (v: number) => (v >= 1e6 ? `${Math.round(v / 1e5) / 10}M` : v >= 1e4 ? `${Math.round(v / 1e3)}k` : v >= 1e3 ? `${Math.round(v / 100) / 10}k` : String(v));

/**
 * The "Your audience" score part for a moment: how the posted shorts most like it did against the typical one.
 * Every logged post counts, weighted by how alike it is (shared traits, squared); the difference in log views
 * becomes points (6 per doubling), shrunk while few posts are alike, at most 15 either way. The label names the
 * closest posts and their views, so the points can be checked. Null when the model is not ready or nothing differs.
 */
export function audiencePart(model: AudienceModel | null | undefined, parts: ScorePart[], durationSec: number): ScorePart | null {
  if (!model?.ready || model.samples.length < 2) return null;
  const traits = traitsOf(parts, durationSec);
  const weighted = model.samples.map((p) => ({ p, w: similarity(traits, p.traits) ** 2 })).filter((x) => x.w > 0);
  const sw = weighted.reduce((n, x) => n + x.w, 0);
  if (!sw) return null;
  const log = (v: number) => Math.log2(v + 1);
  const base = model.samples.reduce((n, p) => n + log(p.views), 0) / model.samples.length;
  const like = weighted.reduce((n, x) => n + x.w * log(x.p.views), 0) / sw;
  const effective = (sw * sw) / weighted.reduce((n, x) => n + x.w * x.w, 0);
  const points = Math.max(-15, Math.min(15, Math.round(6 * (like - base) * (effective / (effective + 2)))));
  if (!points) return null;
  const closest = [...weighted].sort((a, b) => b.w - a.w || b.p.views - a.p.views).slice(0, 2).map((x) => `"${short(x.p.title)}" ${k(x.p.views)}`);
  return { label: `${AUDIENCE_LABEL} (most like ${closest.join(' and ')} views; typical ${k(model.typicalViews ?? 0)})`, points };
}

/** Library posts (or anything shaped like them) as outcomes to learn from. */
export function outcomesFromPosts(posts: Array<{ id: string; title: string; views: number | null; durationUs: number | null; features?: { parts?: ScorePart[] } | null }>): PostOutcome[] {
  return posts.map((p) => ({ id: p.id, title: p.title, views: p.views, parts: p.features?.parts ?? [], durationSec: p.durationUs != null ? p.durationUs / 1e6 : null }));
}
