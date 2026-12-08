import { LibraryDb, LibraryError, json, type Row } from '../db';

/** What a short was when it was made: the score parts behind it, so results can be traced back to them. */
export interface PostFeatures {
  parts?: Array<{ label: string; points: number }>;
  score?: number;
  hook?: string;
  /** Where in the long recording it came from (timeline microseconds) and that recording's name. */
  sourceStart?: number;
  sourceEnd?: number;
  source?: string;
}

export interface PostResults { platform: string | null; url: string | null; posted: string | null; views: number | null; likes: number | null; comments: number | null; shares: number | null; watchPct: number | null }

/** A short that was made (and maybe posted), with how it did once the numbers are in. */
export interface Post extends PostResults {
  id: string; brandId: string; title: string; projectDir: string | null; durationUs: number | null; features: PostFeatures; created: string; updated: string;
  /** Has a view count, so it counts towards what the audience likes. */
  logged: boolean;
}

export type PostInput = Partial<PostResults> & { title: string; projectDir?: string | null; durationUs?: number | null; features?: PostFeatures };
export type PostPatch = Partial<PostResults> & { title?: string };

const num = (v: unknown) => (v == null ? null : Number(v));
const COLS: Record<keyof PostResults | 'title', string> = { title: 'title', platform: 'platform', url: 'url', posted: 'posted', views: 'views', likes: 'likes', comments: 'comments', shares: 'shares', watchPct: 'watch_pct' };

/** Checks one result value: counts are whole numbers from 0, watched is a percentage. Returns a plain message or null. */
export function resultProblem(key: string, v: unknown): string | null {
  if (v == null) return null;
  if (key === 'watchPct') return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 100 ? null : 'Watched must be a percentage from 0 to 100.';
  if (['views', 'likes', 'comments', 'shares'].includes(key)) return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 1e12 ? null : `${key.charAt(0).toUpperCase() + key.slice(1)} must be a whole number, 0 or more.`;
  if (key === 'title') return typeof v === 'string' && v.trim() ? null : 'A post needs a title.';
  return typeof v === 'string' || v === null ? null : `${key} must be text.`;
}

/** Shorts made for a brand and how each did after posting, the record "ship and learn" learns from. */
export class Posts {
  private lib: LibraryDb;
  constructor(lib: LibraryDb) { this.lib = lib; }

  private toPost(r: Row): Post {
    const views = num(r.views);
    return {
      id: String(r.id), brandId: String(r.brand_id), title: String(r.title), projectDir: (r.project_dir as string) ?? null, durationUs: num(r.duration_us),
      platform: (r.platform as string) ?? null, url: (r.url as string) ?? null, posted: (r.posted as string) ?? null,
      views, likes: num(r.likes), comments: num(r.comments), shares: num(r.shares), watchPct: num(r.watch_pct),
      features: json<PostFeatures>(r.features, {}), created: String(r.created), updated: String(r.updated), logged: views != null,
    };
  }
  private check(values: Record<string, unknown>): void {
    for (const [k, v] of Object.entries(values)) { const p = resultProblem(k, v); if (p) throw new LibraryError(p, 'INVALID'); }
  }

  /** Newest first. */
  list(brandId: string, opts: { includeDeleted?: boolean } = {}): Post[] {
    return this.lib.all(`SELECT * FROM posts WHERE brand_id = ? ${opts.includeDeleted ? '' : 'AND deleted_at IS NULL'} ORDER BY created DESC, id DESC`, brandId).map((r) => this.toPost(r));
  }
  get(brandId: string, id: string): Post | null {
    const r = this.lib.get('SELECT * FROM posts WHERE id = ? AND brand_id = ? AND deleted_at IS NULL', id, brandId);
    return r ? this.toPost(r) : null;
  }
  require(brandId: string, id: string): Post {
    const p = this.get(brandId, id);
    if (!p) throw new LibraryError('post not found in this brand', 'NOT_FOUND');
    return p;
  }
  add(brandId: string, input: PostInput): Post {
    if (!this.lib.get('SELECT 1 FROM brands WHERE id = ?', brandId)) throw new LibraryError(`brand ${brandId} not found`, 'NOT_FOUND');
    const { title, projectDir, durationUs, features, ...results } = input;
    this.check({ title, ...results });
    const id = this.lib.id('post'), at = this.lib.stamp();
    this.lib.run(
      'INSERT INTO posts (id, brand_id, project_dir, title, platform, url, posted, duration_us, views, likes, comments, shares, watch_pct, features, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      id, brandId, projectDir ?? null, title.trim().slice(0, 200), results.platform ?? null, results.url ?? null, results.posted ?? null, durationUs ?? null,
      results.views ?? null, results.likes ?? null, results.comments ?? null, results.shares ?? null, results.watchPct ?? null, JSON.stringify(features ?? {}), at, at,
    );
    return this.require(brandId, id);
  }
  /** Set results (or the title); null clears a value. */
  update(brandId: string, id: string, patch: PostPatch): Post {
    this.require(brandId, id);
    this.check(patch as Record<string, unknown>);
    const sets: string[] = [], vals: unknown[] = [];
    for (const [k, v] of Object.entries(patch)) {
      const col = COLS[k as keyof typeof COLS];
      if (!col || v === undefined) continue;
      sets.push(`${col} = ?`); vals.push(k === 'title' ? String(v).trim().slice(0, 200) : v);
    }
    if (sets.length) this.lib.run(`UPDATE posts SET ${sets.join(', ')}, updated = ? WHERE id = ? AND brand_id = ?`, ...vals, this.lib.stamp(), id, brandId);
    return this.require(brandId, id);
  }
  remove(brandId: string, id: string): boolean { return this.lib.run('UPDATE posts SET deleted_at = ? WHERE id = ? AND brand_id = ? AND deleted_at IS NULL', this.lib.stamp(), id, brandId).changes > 0; }
  restore(brandId: string, id: string): boolean { return this.lib.run('UPDATE posts SET deleted_at = NULL WHERE id = ? AND brand_id = ?', id, brandId).changes > 0; }
}
