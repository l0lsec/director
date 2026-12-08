import { createHash } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { assert, sh, tmp, root, fixture, vitest } from '../lib.mjs';
import { launchEditor, addToTimeline } from '../edit-lib.mjs';

// Shorts from two-person footage in the real app: a wide 60 s clip whose face and lip tracks are seeded in the
// analysis cache (the trackers' real output format, two people side by side), found and made from the Shorts panel.
// The short cuts to whoever is talking on Speakers lanes, stacks both people in rows in the quick exchange, and every
// shot fills its part of the 1080x1920 frame.
const S = 1_000_000;
const DUR = 60;
// Person 1 (left) until 22 s, person 2 (right) until 38 s, 2 s turns to 44 s, then person 1.
const talk = (t) => (t < 22 ? 0 : t < 38 ? 1 : t < 44 ? (Math.floor((t - 38) / 2) % 2 === 0 ? 0 : 1) : 0);

/** The app's cache key for a file (apps/desktop/src/main/media/importer.ts quickHash). */
function quickHash(path) {
  const size = statSync(path).size;
  const h = createHash('sha1');
  h.update(String(size));
  const fd = openSync(path, 'r');
  try {
    const chunk = Buffer.alloc(Math.min(1 << 20, size));
    readSync(fd, chunk, 0, chunk.length, 0);
    h.update(chunk);
    if (size > chunk.length) { readSync(fd, chunk, 0, chunk.length, Math.max(0, size - chunk.length)); h.update(chunk); }
  } finally { closeSync(fd); }
  return h.digest('hex');
}

export default async function () {
  const unit = [vitest(['packages/agent/test/shorts.test.ts'], { min: 12 }), vitest(['packages/engine/test/speakers.test.ts'], { min: 2 })].join('; ');
  const dir = tmp('shorts-speakers');
  const video = join(dir, 'two-people.mp4');
  sh(join(root, 'apps', 'desktop', 'build', 'sidecars', 'bin', 'ffmpeg'), ['-v', 'error', '-y', '-stream_loop', '5', '-i', fixture('sync-1080p30.mp4'), '-t', String(DUR), '-c', 'copy', video]);
  // What the trackers would say about it: two faces, left and right, lips moving for whoever is talking.
  const samples = [], faces = [];
  for (let i = 0; i < DUR * 10; i++) {
    const t = i / 10;
    const open = (p) => (talk(t) === p ? 0.05 + 0.04 * Math.sin(t * 17 + p) : 0.01 + 0.002 * Math.sin(t * 3));
    const two = [{ x: 0.2, y: 0.3, w: 0.09, h: 0.16, c: 1 }, { x: 0.7, y: 0.3, w: 0.09, h: 0.16, c: 1 }];
    samples.push({ t, faces: two.map((f, p) => ({ ...f, m: open(p) })) });
    if (i % 3 === 0) faces.push({ t, faces: two });
  }
  // Sentences of six words, 0.4 s a word, 0.7 s between sentences.
  const words = [];
  for (let t = 0.3; t < DUR - 3;) { for (let k = 0; k < 6; k++) { words.push({ text: k === 0 ? 'Here' : k === 5 ? 'week.' : ['is', 'one', 'more', 'idea'][k - 1], start: Math.round(t * S), end: Math.round((t + 0.32) * S) }); t += 0.4; } t += 0.7; }

  const { app, win } = await launchEditor({ preset: 'landscape-1080' });
  const notes = [];
  try {
    const projectDir = await win.evaluate(() => globalThis.__directorProject().dir);
    const cache = join(projectDir, 'cache', 'media', quickHash(video).slice(0, 2), quickHash(video));
    mkdirSync(cache, { recursive: true });
    writeFileSync(join(cache, 'faces-3.json'), JSON.stringify(faces));
    writeFileSync(join(cache, 'speakers-3.json'), JSON.stringify({ content: { x: 0, y: 0, w: 1, h: 1 }, samples }));
    const [cam] = await win.evaluate(async (p) => (await globalThis.__directorLibrary.importPaths([p])).map((m) => m.id), video);
    await addToTimeline(win, cam, 0, 'camera');
    await win.evaluate(({ cam, words }) => globalThis.__directorProjectApply([{ op: 'setMeta', patch: { transcript: [{ mediaId: cam, language: 'en', words }] } }], 'transcript'), { cam, words });

    // The panel: find two short moments on this Mac, check the option, make them.
    await win.click('[data-group="ai"]');
    await win.click('[data-panel="shorts"]');
    await win.waitForSelector('[data-testid="shorts-panel"]');
    await win.evaluate(() => globalThis.__directorShorts.find({ count: 2, length: 'short', picker: 'local' }));
    await win.waitForSelector('[data-testid="make-shorts"]');
    await win.click('.shorts-options summary');
    assert(await win.isChecked('[data-testid="shorts-speakers"]'), '"cut to whoever is talking" is on by default');
    const summary = await win.textContent('.shorts-options summary');
    assert(/cut to who talks/.test(summary), `options summary: ${summary}`);
    await win.click('[data-testid="make-shorts"]');
    await win.waitForSelector('[data-testid="shorts-done"]', { timeout: 120_000 });
    const made = await win.evaluate(() => globalThis.__directorShorts.state().made.map((m) => ({ report: m.report, doc: m.doc })));
    assert(made.length === 2, `made ${made.length}`);
    const line = await win.textContent('[data-testid="made-short"]');
    assert(/cuts to whoever is talking \(\d+ close, \d+ stacked\)/.test(line), `result line: ${line}`);

    let stackedSeen = 0, soloChecked = 0;
    for (const { report, doc } of made) {
      assert(doc.canvas.width === 1080 && doc.canvas.height === 1920, 'vertical');
      assert(report.speakerLayouts > 0 && report.reframed === 0, `report: ${JSON.stringify(report)}`);
      const shots = doc.lanes.filter((l) => l.name.startsWith('Speakers')).flatMap((l) => l.clips);
      assert(shots.length === report.speakerShots && shots.length > 0, `shots ${shots.length} vs ${report.speakerShots}`);
      // Geometry with the compositor's own placement: every shot fills the full frame (close) or a full-width half (stacked).
      const quads = await win.evaluate((doc) => {
        const { lib } = globalThis.__directorMedia;
        const fx = { zoom: 1, shake: { x: 0, y: 0 }, color: null, lut: null, lutStrength: 0, blur: 0, key: null, mask: null };
        const tm = { scale: 1, dx: 0, dy: 0, opacity: 1, blur: 0 };
        return doc.lanes.filter((l) => l.name.startsWith('Speakers')).flatMap((l) => l.clips).map((c) => ({ id: c.id, ...lib.placeLayer(c, 0, 1920, 1080, 1080, 1920, fx, tm) }));
      }, doc);
      for (const s of shots) {
        const q = quads.find((x) => x.id === s.id);
        const stacked = /stacked/.test(s.name);
        if (stacked) {
          assert(Math.abs(q.w - 1080) < 1 && Math.abs(q.h - 960) < 1 && (Math.abs(q.cy - 480) < 1 || Math.abs(q.cy - 1440) < 1), `stacked quad ${JSON.stringify(q)}`);
          stackedSeen++;
        } else {
          assert(q.w >= 1079 && q.h >= 1919 && Math.abs(q.cx - 540) < 1 + (q.w - 1080) / 2 && Math.abs(q.cy - 960) < 1 + (q.h - 1920) / 2, `close quad ${JSON.stringify(q)}`);
          const mid = (s.in + (s.out - s.in) / 2) / S;
          if (![22, 38, 44].some((b) => Math.abs(mid - b) < 1.5) && !(mid > 38 && mid < 44)) {
            assert(s.meta.panel === talk(mid), `shot at source ${mid.toFixed(1)} s shows person ${s.meta.panel + 1}, but person ${talk(mid) + 1} is talking`);
            soloChecked++;
          }
        }
        // Inside its camera piece.
        const base = doc.lanes.flatMap((l) => l.clips).find((c) => c.id === s.meta.speakerLayout);
        assert(base && s.start >= base.start && s.start + (s.out - s.in) <= base.start + (base.out - base.in), 'shot inside its piece');
      }
    }
    const listing = made.map((m) => `${(m.report.sourceStart / S).toFixed(1)}-${(m.report.sourceEnd / S).toFixed(1)}: ` + m.doc.lanes.filter((l) => l.name.startsWith('Speakers')).flatMap((l) => l.clips).map((c) => `${(c.in / S).toFixed(1)}-${(c.out / S).toFixed(1)} p${c.meta.panel}${/stacked/.test(c.name) ? 's' : ''}`).join(' ')).join(' | ');
    assert(soloChecked >= 3, `close shots checked against the talker: ${soloChecked}; ${listing}`);
    notes.push(`2 shorts: ${made.map((m) => `${m.report.speakerShots} shots (${m.report.closeShots} close, ${m.report.stackedShots} stacked)`).join(', ')}; ${soloChecked} close shots show the talker; ${stackedSeen} stacked halves fill 1080x960 rows`);
  } finally { await app.close(); }
  return `${unit}; ${notes.join('; ')}`;
}
