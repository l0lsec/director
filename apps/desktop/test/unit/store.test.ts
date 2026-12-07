import { describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, appendFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdirSync, existsSync } from 'node:fs';
import { createProjectBundle, openProjectBundle, ProjectSession, writeProjectAs, assertTrashable, uniqueBundleDir, safeName } from '../../src/main/store/projectStore';
import { newProject, applyOps, newClip } from '@director/engine';

const root = join(__dirname, '../../../..');

describe('project store', () => {
  it('journals, snapshots and reopens identically', () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'dstore-')), 'a.director');
    createProjectBundle(dir, newProject({ name: 'a', id: 'proj_a' }));
    const s = new ProjectSession(dir, openProjectBundle(dir), 60_000);
    s.journal([{ op: 'setMeta', patch: { name: 'renamed' } }]);
    s.journal([{ op: 'addMarker', marker: { id: 'm1', t: 5, kind: 'note', label: 'x' } }]);
    expect(() => s.journal([{ op: 'removeClip', id: 'missing' }])).toThrow();
    const before = s.doc;
    s.close();
    const again = openProjectBundle(dir);
    expect(again.doc.name).toBe('renamed');
    expect(again.doc.markers).toEqual(before.markers);
    expect(again.seq).toBe(2);
  });

  it('ignores a torn final journal line', () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'dstore-')), 'b.director');
    createProjectBundle(dir, newProject({ name: 'b', id: 'proj_b' }));
    appendFileSync(join(dir, 'journal.jsonl'), JSON.stringify({ seq: 1, ops: [{ op: 'setMeta', patch: { name: 'one' } }] }) + '\n{"seq":2,"ops":[{"op":"setM');
    const r = openProjectBundle(dir);
    expect(r.doc.name).toBe('one');
    expect(r.droppedLines).toBe(1);
  });

  it('SIGKILL mid-edit loses at most the last 2 seconds of ops', async () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'dcrash-')), 'c.director');
    const child = spawn(process.execPath, ['--no-warnings', '--import', join(root, 'scripts/verify/ts-register.mjs'), join(__dirname, '../child/journal-writer.ts'), dir], { stdio: ['ignore', 'pipe', 'pipe'] });
    const acks: Array<{ seq: number; at: number }> = [];
    let err = '';
    child.stderr.on('data', (d) => { err += d; });
    child.stdout.setEncoding('utf8');
    let buf = '';
    child.stdout.on('data', (d: string) => {
      buf += d;
      const lines = buf.split('\n'); buf = lines.pop()!;
      for (const l of lines) { const m = /^ack (\d+) (\d+)/.exec(l); if (m) acks.push({ seq: Number(m[1]), at: Number(m[2]) }); }
    });
    await new Promise((r) => setTimeout(r, 3000));
    const killedAt = Date.now();
    child.kill('SIGKILL');
    await new Promise((r) => child.on('close', r));
    expect(err).toBe('');
    expect(acks.length).toBeGreaterThan(50);
    const r = openProjectBundle(dir);
    const recoveredMax = r.doc.markers.length;
    // Every op acknowledged more than 2 s before the kill must be present.
    const mustHave = acks.filter((a) => a.at <= killedAt - 2000).reduce((m, a) => Math.max(m, a.seq), 0);
    expect(recoveredMax).toBeGreaterThanOrEqual(mustHave);
    // In practice fsync per transaction means nothing acknowledged is lost at all.
    const lastAck = acks[acks.length - 1]!.seq;
    expect(recoveredMax).toBeGreaterThanOrEqual(lastAck);
    expect(r.seq).toBe(recoveredMax);
  });
});

describe('shorts saved as projects', () => {
  /** A small valid project, as a short arrives from the renderer. */
  const short = (name: string) => applyOps(newProject({ name, id: `proj_${Math.random().toString(16).slice(2, 10)}` }), [
    { op: 'addMedia', media: { id: 'm', path: '/Movies/talk.mov', hash: 'h', name: 'talk', kind: 'video', durationUs: 60e6, hasAudio: true, hasVideo: true, width: 1920, height: 1080, addedAt: '' } },
  ]).doc;

  it('writes a document as a new bundle in its own folder and reopens it equal', () => {
    const parent = mkdtempSync(join(tmpdir(), 'dshorts-'));
    const doc = short('Long talk short 1: Why nobody saves');
    const a = writeProjectAs(parent, doc);
    expect(a.dir).toBe(join(parent, 'Long talk short 1- Why nobody saves.director'));
    expect([a.name, a.id]).toEqual([doc.name, doc.id]);
    expect(openProjectBundle(a.dir).doc).toEqual(doc);
    // Same name again: a numbered folder, never over the first one.
    const b = writeProjectAs(parent, { ...doc, id: 'proj_other' });
    expect(b.dir).toBe(join(parent, 'Long talk short 1- Why nobody saves 2.director'));
    expect(openProjectBundle(a.dir).doc.id).toBe(doc.id);
    expect(uniqueBundleDir(parent, doc.name)).toBe(join(parent, 'Long talk short 1- Why nobody saves 3.director'));
    expect(safeName('a/b:c*d?"e"<f>|g')).toBe('a-b-c-d-e-f-g');
  });

  it('refuses an invalid document and writes nothing', () => {
    const parent = mkdtempSync(join(tmpdir(), 'dshorts-'));
    const bad = { ...short('Bad'), lanes: [{ id: 'l', kind: 'camera', name: 'c', muted: false, hidden: false, locked: false, solo: false, clips: [newClip({ id: 'c1', kind: 'media', mediaId: 'missing', start: 0, out: 1e6 })] }] };
    expect(() => writeProjectAs(parent, bad)).toThrow(/references missing media/);
    expect(() => writeProjectAs(parent, { name: 'nope' })).toThrow();
    expect(existsSync(join(parent, 'Bad.director'))).toBe(false);
  });

  it('only closed bundles directly inside the projects folder may go to the Trash', () => {
    const root = mkdtempSync(join(tmpdir(), 'dtrash-'));
    const p = writeProjectAs(root, short('Short'));
    expect(() => assertTrashable(root, p.dir, [])).not.toThrow();
    const code = (f: () => void) => { try { f(); return null; } catch (e) { return (e as { code?: string }).code; } };
    expect(code(() => assertTrashable(root, p.dir, [p.dir]))).toBe('IN_USE');
    const plain = join(root, 'Not a project'); mkdirSync(plain);
    expect(code(() => assertTrashable(root, plain, []))).toBe('NOT_A_PROJECT');
    const outside = writeProjectAs(mkdtempSync(join(tmpdir(), 'delse-')), short('Elsewhere'));
    expect(code(() => assertTrashable(root, outside.dir, []))).toBe('OUTSIDE_ROOTS');
    expect(code(() => assertTrashable(root, root, []))).toBe('OUTSIDE_ROOTS');
    expect(code(() => assertTrashable(root, join(root, '..', 'x.director'), []))).toBe('OUTSIDE_ROOTS');
    const nested = join(p.dir, 'inner.director'); createProjectBundle(nested, short('Inner'));
    expect(code(() => assertTrashable(root, nested, []))).toBe('OUTSIDE_ROOTS');
  });
});
