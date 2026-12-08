// Ship and learn: the shorts made for the active brand, the numbers the person logs after posting them, and what
// those numbers say about the audience (learned on this Mac, used to rank the next moments).
import { create } from 'zustand';
import { learnAudience, outcomesFromPosts, type AudienceModel } from '@director/analysis';
import type { Post, PostFeatures, PostPatch } from '@director/library';
import { lib, activeBrand } from '../../../shell/library';
import { useShell } from '../../../shell/store';
import { plainReason } from '../../../shell/errors';

interface ResultsState { posts: Post[]; model: AudienceModel | null; loaded: boolean; error: string | null }
export const useResults = create<ResultsState>(() => ({ posts: [], model: null, loaded: false, error: null }));

/** Read the brand's posts and learn from them. */
export async function loadResults(): Promise<ResultsState> {
  try {
    const posts = await lib('posts.list', await activeBrand());
    const model = learnAudience(outcomesFromPosts(posts));
    useResults.setState({ posts, model, loaded: true, error: null });
  } catch (e) {
    useResults.setState({ loaded: true, error: `Your results could not be read. ${plainReason(e)}` });
  }
  return useResults.getState();
}

/** Record a short that was just made, with the score parts it was made from. Never fails the make. */
export async function recordMadeShort(input: { title: string; projectDir: string; durationUs: number; features: PostFeatures }): Promise<string | null> {
  try {
    const p = await lib('posts.add', await activeBrand(), input);
    await loadResults();
    return p.id;
  } catch (e) { console.warn('[results] record', e); return null; }
}

export type ResultsInput = Pick<PostPatch, 'views' | 'likes' | 'watchPct' | 'platform' | 'url'>;

/**
 * Parse what was typed for one post: empty clears, "12,400" and "12.4k" read as 12400, watched takes "45" or "45%".
 * Returns the values, or a plain message naming the field that is wrong.
 */
export function parseResults(raw: { views: string; likes: string; watchPct: string; platform?: string; url?: string }): { ok: true; values: ResultsInput } | { ok: false; error: string } {
  const count = (s: string, name: string): number | null | string => {
    const t = s.trim().toLowerCase().replace(/,/g, '');
    if (!t) return null;
    const m = /^(\d+(?:\.\d+)?)\s*([km])?$/.exec(t);
    if (!m) return `${name} must be a number, like 12400 or 12.4k.`;
    const v = Math.round(Number(m[1]) * (m[2] === 'k' ? 1e3 : m[2] === 'm' ? 1e6 : 1));
    return Number.isFinite(v) ? v : `${name} must be a number.`;
  };
  const views = count(raw.views, 'Views'), likes = count(raw.likes, 'Likes');
  if (typeof views === 'string') return { ok: false, error: views };
  if (typeof likes === 'string') return { ok: false, error: likes };
  const w = raw.watchPct.trim().replace(/%$/, '').trim();
  const watchPct = w ? Number(w) : null;
  if (watchPct != null && (!Number.isFinite(watchPct) || watchPct < 0 || watchPct > 100)) return { ok: false, error: 'Watched must be a percentage from 0 to 100, like 45.' };
  return { ok: true, values: { views, likes, watchPct, ...(raw.platform !== undefined ? { platform: raw.platform || null } : {}), ...(raw.url !== undefined ? { url: raw.url.trim() || null } : {}) } };
}

/** Save one post's numbers. Returns null, or a plain message (the typed values stay in the form). */
export async function saveResults(id: string, values: ResultsInput): Promise<string | null> {
  try {
    const before = useResults.getState().model;
    await lib('posts.update', await activeBrand(), id, values);
    const { model } = await loadResults();
    const post = useResults.getState().posts.find((p) => p.id === id);
    const became = !before?.ready && model?.ready;
    useShell.getState().toast(
      became ? `Saved. With ${model!.posts} posts logged, Director now ranks new moments by what your audience watched.`
        : model?.ready ? `Saved the numbers for "${post?.title}". What your audience likes is updated.`
        : `Saved the numbers for "${post?.title}". ${Math.max(0, (model?.needed ?? 5) - (model?.posts ?? 0))} more and Director starts learning from them.`,
      'ok');
    return null;
  } catch (e) { return `Not saved: ${plainReason(e)}`; }
}

/** Take a post out of the results (Undo puts it back). */
export async function removePost(id: string): Promise<void> {
  const b = await activeBrand();
  const title = useResults.getState().posts.find((p) => p.id === id)?.title ?? 'that short';
  await lib('posts.remove', b, id);
  await loadResults();
  useShell.getState().toast(`Removed "${title}" from your results.`, 'info', { action: { label: 'Undo', run: async () => { await lib('posts.restore', b, id); await loadResults(); } } });
}

(globalThis as Record<string, unknown>).__directorResults = { load: loadResults, save: saveResults, remove: removePost, parse: parseResults, state: () => useResults.getState() };
