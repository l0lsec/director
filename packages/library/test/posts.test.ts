import { describe, it, expect, beforeEach } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Library, LibraryError } from '../src';

let clock = 0;
const now = () => new Date(Date.UTC(2026, 11, 1) + (clock++) * 1000).toISOString();
let dir: string;
let lib: Library;
beforeEach(() => { clock = 0; dir = mkdtempSync(join(tmpdir(), 'director-posts-')); lib = new Library(join(dir, 'library.sqlite'), now); });

describe('posts (ship and learn)', () => {
  it('records made shorts per brand with what they were made from, newest first', () => {
    const a = lib.brands.create('Main'), b = lib.brands.create('Side');
    const p1 = lib.posts.add(a.id, { title: 'Why nobody saves', projectDir: '/p/1', durationUs: 24e6, features: { parts: [{ label: 'Opens with a question', points: 12 }], score: 70, hook: 'Why do most people never save?' } });
    const p2 = lib.posts.add(a.id, { title: '  Three habits  ', durationUs: 41e6 });
    lib.posts.add(b.id, { title: 'Other brand' });
    expect(lib.posts.list(a.id).map((p) => p.title)).toEqual(['Three habits', 'Why nobody saves']);
    expect(p1).toMatchObject({ logged: false, views: null, projectDir: '/p/1', features: { score: 70, parts: [{ label: 'Opens with a question', points: 12 }] } });
    expect(p2.features).toEqual({});
    expect(lib.posts.list(b.id)).toHaveLength(1);
    expect(() => lib.posts.add('brand_nope', { title: 'x' })).toThrow('brand brand_nope not found');
  });

  it('logs results, clears with null, and refuses bad numbers plainly without changing anything', () => {
    const a = lib.brands.create('Main');
    const p = lib.posts.add(a.id, { title: 'Why nobody saves' });
    const u = lib.posts.update(a.id, p.id, { views: 12400, likes: 830, watchPct: 46.5, platform: 'instagram', url: 'https://instagram.com/p/x' });
    expect(u).toMatchObject({ views: 12400, likes: 830, watchPct: 46.5, platform: 'instagram', logged: true });
    expect(u.updated > p.updated).toBe(true);
    expect(lib.posts.update(a.id, p.id, { likes: null }).likes).toBeNull();
    for (const [patch, msg] of [[{ views: -1 }, 'Views must be a whole number, 0 or more.'], [{ views: 1.5 }, 'Views must be a whole number, 0 or more.'], [{ watchPct: 120 }, 'Watched must be a percentage from 0 to 100.'], [{ title: ' ' }, 'A post needs a title.']] as const) {
      const e = (() => { try { lib.posts.update(a.id, p.id, patch as never); return null; } catch (x) { return x as LibraryError; } })();
      expect([e?.code, e?.message]).toEqual(['INVALID', msg]);
    }
    expect(lib.posts.get(a.id, p.id)).toMatchObject({ views: 12400, watchPct: 46.5, title: 'Why nobody saves' });
    expect(() => lib.posts.update(lib.brands.create('Other').id, p.id, { views: 1 })).toThrow('post not found in this brand');
  });

  it('removes with restore', () => {
    const a = lib.brands.create('Main');
    const p = lib.posts.add(a.id, { title: 'Gone soon' });
    expect(lib.posts.remove(a.id, p.id)).toBe(true);
    expect(lib.posts.list(a.id)).toEqual([]);
    expect(lib.posts.list(a.id, { includeDeleted: true })).toHaveLength(1);
    expect(lib.posts.restore(a.id, p.id)).toBe(true);
    expect(lib.posts.list(a.id).map((x) => x.id)).toEqual([p.id]);
  });

  it('adds the posts table to a library made before it, keeping what is there', () => {
    lib.close();
    const path = join(dir, 'old.sqlite');
    const old = new DatabaseSync(path);
    // A library at the first schema version, as 0.1.3 left it.
    const fresh = new Library(join(dir, 'tmp.sqlite'), now);
    const v1 = (fresh.db.db.prepare("SELECT sql FROM sqlite_master WHERE type IN ('table','index') AND name NOT LIKE 'posts%' AND name NOT LIKE 'chats%' AND sql IS NOT NULL").all() as Array<{ sql: string }>).map((r) => r.sql);
    fresh.close();
    for (const sql of v1) old.exec(sql);
    old.exec("INSERT INTO brands (id, name, created, archived) VALUES ('brand_old', 'Old', '2026-01-01', 0); PRAGMA user_version = 1;");
    old.close();
    const up = new Library(path, now);
    expect(up.db.version).toBe(3);
    expect(up.brands.list().map((b) => b.id)).toEqual(['brand_old']);
    expect(up.posts.add('brand_old', { title: 'First' }).title).toBe('First');
    up.close();
  });
});
