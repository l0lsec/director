import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { assert, tmp, vitest } from '../lib.mjs';
import { launchEditor, importFixtures, addToTimeline, exportAndWait } from '../edit-lib.mjs';
import { call, mcpConnect } from '../swipe-lib.mjs';
import { must, tool } from '../agent-lib.mjs';

// Motion graphics in the real app: made from the panel (text and templates), drawn by the shared compositor,
// edited in the inspector with undo, exported, and made by an MCP agent.
const S = 1_000_000;

/** Page side: render the open project at t (seconds) offscreen and describe where accent-colored pixels are, row by row. */
const ANALYZE = `
  globalThis.__motionRows = async (t, scale = 0.5) => {
    const { lib } = globalThis.__directorMedia;
    const doc = globalThis.__directorProject().doc;
    globalThis.__mcomp ??= new lib.Compositor(new OffscreenCanvas(16, 16));
    globalThis.__mtext ??= new lib.TextRenderer();
    const comp = globalThis.__mcomp;
    lib.renderFrame(comp, doc, Math.round(t * 1e6), () => null, globalThis.__mtext, scale);
    const W = comp.width, H = comp.height, px = comp.readPixels(0, 0, W, H);
    const rows = [];
    for (let y = 0; y < H; y++) {
      let n = 0, min = W, max = -1;
      for (let x = 0; x < W; x++) {
        const i = (y * W + x) * 4;
        if (Math.abs(px[i] - 245) < 30 && Math.abs(px[i + 1] - 184) < 35 && Math.abs(px[i + 2] - 61) < 45) { n++; if (x < min) min = x; if (x > max) max = x; }
      }
      if (n) rows.push([y, n, min, max]);
    }
    return { W, H, rows };
  };
`;
/** Group rows with accent pixels into bands (a bar, a dot, an underline) separated by empty rows. */
function bands(rows) {
  const out = [];
  for (const [y, n, min, max] of rows) {
    const last = out[out.length - 1];
    if (last && y - last.y1 <= 2) { last.y1 = y; last.n += n; last.min = Math.min(last.min, min); last.max = Math.max(last.max, max); last.width = Math.max(last.width, max - min + 1); }
    else out.push({ y0: y, y1: y, n, min, max, width: max - min + 1 });
  }
  return out.filter((b) => b.y1 - b.y0 >= 3);
}
const accent = (r) => r.rows.reduce((s, x) => s + x[1], 0);
const doc = (win) => win.evaluate(() => globalThis.__directorProject().doc);
const motionClips = async (win) => (await doc(win)).lanes.flatMap((l) => l.clips.filter((c) => c.kind === 'motion').map((c) => ({ ...c, lane: l.kind })));

export default async function () {
  const unit = [
    vitest(['packages/engine/test/motion.test.ts'], { min: 12 }), vitest(['packages/media/test/motion.test.ts'], { min: 6 }), vitest(['packages/agent/test/motion.test.ts'], { min: 6 }),
  ].join('; ');
  const out = tmp('motion-export');
  const shots = process.env.DIRECTOR_SHOT_DIR ?? tmp('motion-shots');
  const { app, win } = await launchEditor({ preset: 'vertical-1080', env: { DIRECTOR_EXPORT_DIR: out } });
  const notes = [];
  try {
    const [speech] = await importFixtures(win, ['speech.wav']);
    await addToTimeline(win, speech, 0, 'voice');
    await win.evaluate(ANALYZE);
    const rows = (t) => win.evaluate((t) => globalThis.__motionRows(t), t);
    const seek = (t) => win.evaluate((t) => { globalThis.__directorEditCmd.seek(Math.round(t * 1e6)); }, t);
    /** Save the whole frame at t, straight from the compositor (half size), for review. */
    const frame = async (t, name) => {
      const b64 = await win.evaluate(async (t) => {
        await globalThis.__motionRows(t);
        const comp = globalThis.__mcomp, W = comp.width, H = comp.height;
        const cv = new OffscreenCanvas(W, H);
        cv.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(comp.readPixels(0, 0, W, H)), W, H), 0, 0);
        const buf = new Uint8Array(await (await cv.convertToBlob({ type: 'image/png' })).arrayBuffer());
        let s = ''; for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode(...buf.subarray(i, i + 0x8000));
        return btoa(s);
      }, t);
      writeFileSync(join(shots, name), Buffer.from(b64, 'base64'));
    };

    // 1. From text in the Motion panel (Style group): bars, added with Cmd+Enter.
    await win.click('[data-group="style"]');
    await win.click('[data-panel="motion"]');
    await win.waitForSelector('[data-testid="motion-panel"]');
    assert(await win.isDisabled('[data-testid="motion-add"]'), 'Add is disabled until there is text');
    await win.fill('[data-testid="motion-text"]', 'Where the money went\nRent: 1400\nFood: 700\nApps: 350');
    const guess = await win.textContent('[data-testid="motion-guess"]');
    assert(/Makes a bar chart: Where the money went: Rent 1,400; Food 700; Apps 350/.test(guess), `live guess: ${guess}`);
    await win.focus('[data-testid="motion-text"]');
    await win.keyboard.press('Meta+Enter');
    await win.waitForFunction(() => globalThis.__directorProject().doc.lanes.some((l) => l.clips.some((c) => c.kind === 'motion')));
    let mc = await motionClips(win);
    assert(mc.length === 1 && mc[0].lane === 'graphics' && mc[0].start === 0 && mc[0].out === 4 * S && mc[0].motion.type === 'bars', `bars clip: ${JSON.stringify(mc.map((c) => [c.lane, c.start, c.out, c.motion.type]))}`);
    assert(await win.inputValue('[data-testid="motion-text"]') === '', 'the box clears after adding');
    await win.waitForSelector('[data-testid="motion-fields"]');
    assert(await win.inputValue('[data-testid="motion-type"]') === 'bars', 'the inspector shows it');
    const undoLabel = await win.evaluate(() => globalThis.__directorProject().undoLabel);
    assert(undoLabel === 'Add bar chart', `one undo step: ${undoLabel}`);

    // Pixels: nothing at the first frame; three bars at 1 : 0.5 : 0.25 once grown.
    assert(accent(await rows(0)) === 0, 'invisible at its first frame');
    const grown = bands((await rows(3.4)).rows).filter((b) => b.y1 - b.y0 >= 15);
    assert(grown.length === 3, `three bars: ${JSON.stringify(grown)}`);
    const [a, b, c] = grown.map((x) => x.width);
    assert(Math.abs(b / a - 0.5) < 0.03 && Math.abs(c / a - 0.25) < 0.03, `bar lengths ${a}, ${b}, ${c}`);
    const early = bands((await rows(0.7)).rows).filter((x) => x.y1 - x.y0 >= 15);
    assert(early.length >= 1 && early[0].width < a * 0.95, `bars still growing at 0.7 s: ${early.map((x) => x.width)} vs ${a}`);
    notes.push(`bars from text: lengths ${a}:${b}:${c} px (1 : ${(b / a).toFixed(2)} : ${(c / a).toFixed(2)})`);

    // 2. Inspector: change the bars (undo restores), and an invalid edit keeps the text and changes nothing.
    await win.fill('[data-testid="motion-items"]', 'Rent: 1400\nFood: 1400');
    await win.click('[data-testid="motion-type"]');
    await win.keyboard.press('Escape');
    await win.waitForFunction(() => globalThis.__directorProject().undoLabel === 'Motion bars');
    const equal = bands((await rows(3.4)).rows).filter((x) => x.y1 - x.y0 >= 15).map((x) => x.width);
    assert(equal.length === 2 && Math.abs(equal[0] - equal[1]) <= 2, `two equal bars after the edit: ${equal}`);
    await win.evaluate(() => globalThis.__directorUndo());
    mc = await motionClips(win);
    assert(mc[0].motion.items.length === 3, 'undo restores the three bars');
    const before = JSON.stringify(await doc(win));
    await win.fill('[data-testid="motion-items"]', 'Only one');
    await win.click('[data-testid="motion-type"]');
    await win.keyboard.press('Escape');
    await win.waitForSelector('[data-testid="motion-error"]');
    assert(/bars take 2 to 6 items/.test(await win.textContent('[data-testid="motion-error"]')), 'plain error');
    assert(await win.inputValue('[data-testid="motion-items"]') === 'Only one', 'the text is kept');
    assert(JSON.stringify(await doc(win)) === before, 'nothing changed');
    await win.fill('[data-testid="motion-items"]', 'Rent: 1400\nFood: 700\nApps: 350');
    await win.click('[data-testid="motion-type"]');
    await win.keyboard.press('Escape');
    notes.push('inspector edit with undo, invalid edit refused and kept');

    // 3. Templates at other times: list at 5 s, stat at 10 s, title at 15 s, flow at 20 s.
    const addTemplate = async (type, t) => { await seek(t); await win.click(`[data-motion-type="${type}"]`); await win.waitForFunction((type) => globalThis.__directorProject().doc.lanes.some((l) => l.clips.some((c) => c.kind === 'motion' && c.motion.type === type)), type); };
    await addTemplate('list', 5);
    await addTemplate('stat', 10);
    await addTemplate('title', 15);
    await addTemplate('flow', 20);
    mc = await motionClips(win);
    assert(mc.length === 5 && mc.every((c) => c.lane === 'graphics'), `five graphics: ${mc.map((c) => `${c.motion.type}@${c.start / S}`)}`);

    // List: its three dots appear one by one.
    const dots = async (t) => bands((await rows(t)).rows).filter((x) => x.y1 - x.y0 >= 6 && x.width < 40).length;
    const d1 = await dots(5.55), d2 = await dots(6.3), d3 = await dots(8.2);
    assert(d1 <= 1 && d2 >= 2 && d3 === 3, `list dots over time: ${d1}, ${d2}, ${d3}`);
    // Stat: the number grows as it counts, then holds.
    const s1 = accent(await rows(10.35)), s2 = accent(await rows(11.6)), s3 = accent(await rows(13));
    assert(s1 < s2 && Math.abs(s2 - s3) / s3 < 0.05, `stat accent pixels ${s1} < ${s2} ~ ${s3}`);
    // Stat digits: at three moments of the count-up the app's frame is compared, inside the number's box, with
    // reference drawings of the number the count-up should show then (computed here from its easing) and of a wrong one.
    const statClip = (await motionClips(win)).find((c) => c.motion.type === 'stat');
    const ease = (x) => 1 - Math.pow(1 - Math.min(1, Math.max(0, x)), 3);
    const shownAt = (rel) => { const p = ease((rel - 0.15) / 0.9); return p >= 1 ? statClip.motion.value : Math.round(statClip.motion.value * p); };
    const fmt = (v) => `${statClip.motion.prefix ?? ''}${v.toLocaleString('en-US')}${statClip.motion.suffix ?? ''}`;
    const digits = [];
    for (const t of [10.45, 10.7, 11.6]) {
      const rel = t - statClip.start / S, v = shownAt(rel), wrongV = v >= 40 ? v - 20 : v + 20;
      const r = await win.evaluate(async ({ t, rel, dur, spec, expected, wrong }) => {
        const { lib } = globalThis.__directorMedia;
        await globalThis.__motionRows(t);
        const comp = globalThis.__mcomp, W = comp.width, H = comp.height, app = comp.readPixels(0, 0, W, H);
        const ref = (text) => {
          const cv = new OffscreenCanvas(W, H), c = cv.getContext('2d');
          c.fillStyle = '#000'; c.fillRect(0, 0, W, H);
          const f = lib.motionFrame(spec, rel, dur);
          lib.drawMotion(c, spec, { ...f, stat: { ...f.stat, shown: text } }, W, H);
          return c.getImageData(0, 0, W, H).data;
        };
        const a = ref(expected), b = ref(wrong);
        // The number's box: accent-colored pixels in either reference (the digits are drawn in the accent color).
        let x0 = W, y0 = H, x1 = -1, y1 = -1;
        for (const img of [a, b]) for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
          const i = (y * W + x) * 4;
          if (Math.abs(img[i] - 245) < 30 && Math.abs(img[i + 1] - 184) < 35 && Math.abs(img[i + 2] - 61) < 45 && y < H * 0.6) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
        }
        const diff = (img) => { let d = 0, n = 0; for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) { const i = (y * W + x) * 4; d += Math.abs(app[i] - img[i]) + Math.abs(app[i + 1] - img[i + 1]) + Math.abs(app[i + 2] - img[i + 2]); n += 3; } return d / Math.max(1, n); };
        return { box: [x0, y0, x1, y1], expected: diff(a), wrong: diff(b) };
      }, { t, rel, dur: (statClip.out - statClip.in) / S, spec: statClip.motion, expected: fmt(v), wrong: fmt(wrongV) });
      assert(r.box[2] > r.box[0] && r.expected < 6 && r.expected * 3 < r.wrong, `at ${t} s the app shows ${fmt(v)}: differs ${r.expected.toFixed(2)} from it and ${r.wrong.toFixed(2)} from ${fmt(wrongV)}`);
      digits.push(`${fmt(v)} at ${rel.toFixed(2)} s (${r.expected.toFixed(1)} vs ${r.wrong.toFixed(1)} for ${fmt(wrongV)})`);
    }
    notes.push(`stat digits match the count-up: ${digits.join(', ')}`);
    // Title: no highlight until the words have landed.
    const t1 = accent(await rows(15.3)), t2 = accent(await rows(18.5));
    assert(t1 === 0 && t2 > 500, `title highlight ${t1} then ${t2}`);
    // Flow: boxes and arrows draw in, more accent over time.
    const f1 = accent(await rows(20.4)), f2 = accent(await rows(23));
    assert(f2 > f1 * 2, `flow ${f1} then ${f2}`);
    notes.push(`list dots ${d1}->${d2}->${d3}, stat ${s1}->${s2}, title highlight 0->${t2}, flow ${f1}->${f2}`);

    // 4. Type change in the inspector keeps it valid.
    await win.evaluate((id) => globalThis.__directorEditCmd.setEdit({ selection: [id] }), mc.find((c) => c.motion.type === 'flow').id);
    await win.selectOption('[data-testid="motion-type"]', 'list');
    await win.waitForFunction(() => globalThis.__directorProject().undoLabel === 'Motion type');
    const conv = (await motionClips(win)).find((c) => c.start === 20 * S).motion;
    assert(conv.type === 'list' && conv.items.length >= 2, `converted: ${JSON.stringify(conv)}`);
    await win.evaluate(() => globalThis.__directorUndo());

    // Screenshots: the panel and inspector, then each type at its hold in vertical and landscape frames.
    await seek(3);
    await win.waitForTimeout(400);
    await win.screenshot({ path: join(shots, 'motion-ui.png') });
    const holds = [['bars', 3], ['list', 8.3], ['stat', 12.5], ['title', 18.4], ['flow', 23.4]];
    for (const [name, t] of holds) await frame(t, `motion-${name}-vertical.png`);
    await win.evaluate(() => globalThis.__directorProjectApply([{ op: 'setCanvas', patch: { width: 1920, height: 1080 } }], 'landscape'));
    for (const [name, t] of holds) await frame(t, `motion-${name}-landscape.png`);
    const wide = bands((await rows(3.4)).rows).filter((x) => x.y1 - x.y0 >= 10).map((x) => x.width);
    assert(wide.length === 3 && Math.abs(wide[1] / wide[0] - 0.5) < 0.03, `landscape bars ${wide}`);
    await win.evaluate(() => globalThis.__directorUndo());

    // 5. Export the first 4.5 s: the bars are in the file, fully grown at 3.4 s and absent at the first frame.
    const job = await exportAndWait(win, 'reels-30', `${out}/motion.mp4`, { range: { from: 0, to: 4.5 * S } });
    assert(job.status === 'done', `export ${job.status}: ${job.error}`);
    const frameAccent = (sec) => {
      const buf = execFileSync('ffmpeg', ['-v', 'error', '-ss', String(sec), '-i', `${out}/motion.mp4`, '-frames:v', '1', '-vf', 'scale=540:960', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { maxBuffer: 64 * 1024 * 1024 });
      let n = 0;
      for (let i = 0; i < buf.length; i += 3) if (Math.abs(buf[i] - 245) < 40 && Math.abs(buf[i + 1] - 184) < 45 && Math.abs(buf[i + 2] - 61) < 55) n++;
      return n;
    };
    const e0 = frameAccent(0), e1 = frameAccent(3.4);
    const live = accent(await rows(3.4));
    assert(e0 === 0 && Math.abs(e1 - live) / live < 0.15, `export accent pixels: ${e0} at 0 s, ${e1} at 3.4 s (preview ${live})`);
    notes.push(`exported: bars in the file (${e1} accent px vs ${live} in preview)`);

    // 6. An MCP agent adds one from text.
    const { client } = await mcpConnect(win, { name: 'motion-check' });
    await call(win, 'agent:setMode', { mode: 'auto' });
    const r = await must(client, 'add_motion', { text: 'Idea -> Script -> Record -> Edit', start: 26, duration: 4 });
    assert(r.applied && r.result.type === 'flow', `agent add: ${JSON.stringify(r).slice(0, 200)}`);
    const agentPx = accent(await rows(29));
    assert(agentPx > 1000, `agent flow drawn: ${agentPx}`);
    const bad = await tool(client, 'add_motion', { type: 'stat', start: 31 });
    assert(/needs a number/.test(bad.error ?? ''), `agent error: ${JSON.stringify(bad).slice(0, 200)}`);
    await client.close();
    notes.push('MCP add_motion');

    // 7. Ideas from what was said: a transcript with a list and a number; the panel lists both and adds one where it is said.
    await win.evaluate(() => globalThis.__directorEditCmd.setEdit({ panel: 'motion' }));
    await win.waitForSelector('[data-testid="motion-ideas"]');
    const lines = ['Here are 3 rules.', 'First, ship weekly.', 'Second, keep it short.', 'Third, end on a lesson.', '40% of viewers leave in 3 seconds.'];
    await win.evaluate((lines) => {
      const d = globalThis.__directorProject().doc;
      const voice = d.lanes.find((l) => l.kind === 'voice').clips[0];
      const words = []; let t = 1e6;
      for (const line of lines) { for (const w of line.split(' ')) { words.push({ text: w, start: t, end: t + 300_000 }); t += 350_000; } t += 500_000; }
      globalThis.__directorProjectApply([{ op: 'setMeta', patch: { transcript: [{ mediaId: voice.mediaId, language: 'en', words }] } }], 'transcript');
    }, lines);
    await win.waitForFunction(() => document.querySelectorAll('[data-testid="motion-idea"]').length === 2);
    const kinds = await win.$$eval('[data-testid="motion-idea"]', (els) => els.map((e) => `${e.dataset.type}: ${e.textContent}`));
    assert(/^list: 0:01\.0List/.test(kinds[0]) && /Lists 3 points/.test(kinds[0]) && /^stat: /.test(kinds[1]) && /Says a number: 40%/.test(kinds[1]), `ideas: ${kinds.join(' | ')}`);
    const statIdea = await win.evaluate(() => globalThis.__directorMotion.ideas(globalThis.__directorAnalysis.timelineWords(globalThis.__directorProject().doc)).find((i) => i.type === 'stat'));
    await (await win.$$('[data-testid="motion-idea-add"]'))[1].click();
    await win.waitForFunction(() => globalThis.__directorProject().undoLabel === 'Add stat');
    const placed = (await motionClips(win)).find((c) => c.motion.type === 'stat' && c.motion.value === 40);
    assert(placed && Math.abs(placed.start - statIdea.start) < 40_000 && placed.motion.suffix === '%' && placed.lane === 'graphics', `idea placed where it is said: ${placed?.start} vs ${statIdea.start}`);
    const buttons = await win.$$eval('[data-testid="motion-idea-add"]', (b) => b.map((x) => x.textContent));
    assert(buttons[1] === 'Added' && buttons[0] === 'Add', `buttons after adding: ${buttons}`);
    notes.push(`ideas from a transcript: list and stat listed, the stat added at ${(placed.start / S).toFixed(2)} s where "40%" is said`);
    return `${unit}; ${notes.join('; ')}; screenshots in ${shots}`;
  } finally { await app.close(); }
}
