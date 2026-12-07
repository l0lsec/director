import { writeFileSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { join, basename } from 'node:path';
import { assert, groundTruth, tmp, vitest, ffprobe } from '../lib.mjs';
import { launchEditor, importFixtures, fillLane, speechProject } from '../edit-lib.mjs';
import { call, mcpConnect } from '../swipe-lib.mjs';
import { tool, must } from '../agent-lib.mjs';

// Shorts from a long recording: the Shorts panel in the real app, with real transcription of a three-minute talk.
const state = (win) => win.evaluate(() => { const s = globalThis.__directorShorts.state(); return { ...s, made: s.made.map((m) => ({ dir: m.dir, report: m.report, exportJobId: m.exportJobId, exportPath: m.exportPath, trashed: !!m.trashed })) }; });
const doc = (win) => win.evaluate(() => globalThis.__directorProject().doc);
const reply = (moments) => ({ model: 'claude-opus-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: typeof moments === 'string' ? moments : JSON.stringify({ moments }) }], usage: { input_tokens: 5000, output_tokens: 200 } });
const norm = (s) => s.toLowerCase().replace(/[^a-z0-9' ]+/g, ' ').replace(/\s+/g, ' ').trim();
/** Share of [a0, a1] that [b0, b1] covers. */
const cover = (a0, a1, b0, b1) => Math.max(0, Math.min(a1, b1) - Math.max(a0, b0)) / (a1 - a0);

export default async function () {
  const unit = [
    vitest(['packages/analysis/test/moments.test.ts'], { min: 8 }), vitest(['packages/ai/test/moments.test.ts'], { min: 4 }),
    vitest(['packages/agent/test/shorts.test.ts'], { min: 8 }), vitest(['apps/desktop/test/unit/store.test.ts'], { min: 5 }),
  ].join('; ');
  const g = groundTruth().longform;
  const strong = g.paragraphs.filter((p) => p.strong);
  const replay = join(tmp('shorts-replay'), 'replay.json');
  writeFileSync(replay, JSON.stringify({ moments: reply('this is not JSON') }));
  const trash = tmp('shorts-trash');
  const exportDir = tmp('shorts-exports');
  const shots = process.env.DIRECTOR_SHOT_DIR ?? tmp('shorts-shots');
  const { app, win, projects } = await launchEditor({ preset: 'landscape-1080', env: { DIRECTOR_CLAUDE_REPLAY: replay, DIRECTOR_TRASH_DIR: trash, DIRECTOR_EXPORT_DIR: exportDir } });
  const notes = [];
  try {
    // A wide camera over the whole talk (muted), the talk on the Voice lane, transcribed for real.
    const [cam] = await importFixtures(win, ['sync-1080p30.mp4']);
    await fillLane(win, cam, 'camera', Math.round(g.durationSec * 1e6), 10_000_000);
    await win.evaluate(() => { const d = globalThis.__directorProject().doc; globalThis.__directorProjectApply(d.lanes.find((l) => l.kind === 'camera').clips.map((c) => ({ op: 'updateClip', id: c.id, patch: { audio: { ...c.audio, muted: true } } })), 'mute camera'); });
    await speechProject(win, 'longform.wav');
    const words = await win.evaluate(() => globalThis.__directorAnalysis.timelineWords(globalThis.__directorProject().doc).map((w) => ({ text: w.text, start: w.start, end: w.end })));
    assert(words.length > 380, `transcribed ${words.length} words`);

    // The panel, reached the way a person does: the AI group, then Shorts.
    await win.click('[data-group="ai"]');
    await win.click('[data-panel="shorts"]');
    await win.waitForSelector('[data-testid="shorts-panel"]');
    assert(await win.inputValue('[data-testid="shorts-picker"]') === 'claude', 'Claude is the default picker when a key is set');
    await win.selectOption('#shorts-count', '3');

    // 1. Claude fails plainly, keeps the settings, and Try again works once it answers.
    await win.click('[data-testid="find-moments"]');
    await win.waitForSelector('[data-testid="shorts-error"]', { timeout: 120_000 });
    const errText = await win.textContent('[data-testid="shorts-error"]');
    assert(/Finding moments did not work\. Claude answered in a form Director could not read\. Try again\./.test(errText), `plain error: ${errText}`);
    assert(await win.inputValue('#shorts-count') === '3', 'settings kept after the error');
    const us = (s) => Math.round(s * 1e6);
    const inP = (p) => words.filter((w) => w.start >= us(p.start) - 400_000 && w.end <= us(p.end) + 400_000);
    const p3 = inP(strong[1]), p1 = inP(strong[0]);
    writeFileSync(replay, JSON.stringify({ moments: reply([
      { start: p3[3].start / 1e6, end: p3[p3.length - 4].end / 1e6, title: 'Biggest mistake \u2014 first clients', reason: 'A confession with a clear lesson.' },
      { start: p1[0].start / 1e6, end: p1[p1.length - 1].end / 1e6, title: 'Why nobody saves', reason: 'Question hook and a takeaway.' },
    ]) }));
    await win.click('[data-testid="shorts-error"] button');
    await win.waitForSelector('[data-testid="moment"]', { timeout: 60_000 });
    let s = await state(win);
    assert(s.pickedBy === 'claude' && s.moments.length === 2, `Claude moments: ${s.moments.length}`);
    assert(s.moments[0].title === 'Biggest mistake: first clients', `dash replaced: ${s.moments[0].title}`);
    // Widened to whole sentences: starts on the part's first word, ends on its last.
    // Widened to whole sentences of the real transcript: it starts where the asked word's sentence starts and ends
    // where the asked last word's sentence ends.
    const sents = await win.evaluate((ws) => globalThis.__directorAnalysis.sentences(ws).map((x) => [x.start, x.end]), words);
    const sentOf = (t) => sents.find(([a, b]) => a <= t && t <= b);
    const [sa] = sentOf(p3[3].start), [, sb] = sentOf(p3[p3.length - 4].end);
    assert(s.moments[0].start === sa && s.moments[0].end === sb, `snapped to sentences: ${s.moments[0].start}-${s.moments[0].end} vs ${sa}-${sb}`);
    assert(sa === p3[0].start, 'starts on the first sentence of the part');
    await win.click('[data-testid="moment"] >> nth=0 >> [data-testid="moment-score"]');
    const why = await win.textContent('[data-testid="moment-why"]');
    assert(why.includes('Claude: A confession with a clear lesson.'), 'Claude reason shown');
    const rows = await win.$$eval('[data-testid="moment-why"] tr', (trs) => trs.map((tr) => [...tr.querySelectorAll('td')].map((td) => td.textContent)));
    const total = Number(rows[rows.length - 1][1]);
    const parts = rows.slice(0, -1).reduce((n, r) => n + Number(r[1]), 0);
    assert(total === s.moments[0].score && (parts === total || total === 0 || total === 100), `score ${total} is its parts (${parts})`);
    notes.push(`Claude: error then ${s.moments.length} moments, snapped, score ${total} = ${rows.length - 2} parts + 40`);

    // 2. This Mac's picks: the two strong parts of the talk, never a mid-thought start.
    await win.click('[data-testid="find-again"]');
    await win.selectOption('[data-testid="shorts-picker"]', 'local');
    await win.selectOption('#shorts-count', '5');
    await win.selectOption('#shorts-length', 'medium');
    await win.click('[data-testid="find-moments"]');
    await win.waitForFunction(() => globalThis.__directorShorts.state().phase === 'review' && globalThis.__directorShorts.state().pickedBy === 'local', null, { timeout: 60_000 });
    s = await state(win);
    assert(s.moments.length >= 2, `local moments: ${s.moments.length}`);
    for (const m of s.moments) {
      assert(m.durationSec >= 30 && m.durationSec <= 60, `length ${m.durationSec}`);
      assert(!/^(and|but|so)\b/i.test(m.text), `starts mid-thought: ${m.text.slice(0, 40)}`);
    }
    const top2 = s.moments.slice(0, 2);
    for (const p of strong) {
      const best = Math.max(...top2.map((m) => cover(us(p.start), us(p.end), m.start, m.end)));
      assert(best >= 0.8, `"${p.firstLine}" is covered ${(best * 100).toFixed(0)}% by a top-two moment: ${JSON.stringify(top2.map((m) => [m.start / 1e6, m.end / 1e6, m.title]))}`);
    }
    notes.push(`this Mac: ${s.moments.length} moments, top two are the strong parts (${top2.map((m) => `"${m.title}" ${m.score}`).join(', ')})`);

    // Keyboard: Tab to the first moment's checkbox and toggle it with Space, then back.
    await win.focus('[data-testid="moment"] >> nth=0 >> input[type="checkbox"]');
    await win.keyboard.press('Space');
    assert(!(await state(win)).keep.includes(s.moments[0].id), 'Space unticks');
    await win.keyboard.press('Space');
    assert((await state(win)).keep.includes(s.moments[0].id), 'Space ticks again');
    await win.keyboard.press('Tab');
    assert(await win.evaluate(() => document.activeElement?.getAttribute('data-testid')) === 'moment-title', 'Tab moves to the title');

    // Keep only the top two, rename the first, export each.
    for (const m of s.moments.slice(2)) await win.click(`[data-moment="${m.id}"] input[type="checkbox"]`);
    await win.fill('[data-testid="moment"] >> nth=0 >> [data-testid="moment-title"]', 'The one money habit');
    await win.click('.shorts-options summary');
    await win.selectOption('[data-testid="shorts-export"]', 'reels-30');
    assert((await win.textContent('[data-testid="make-shorts"]')).trim() === 'Make 2 shorts', 'button names the count');

    // Screenshots for review: default window, then the minimum size.
    await win.screenshot({ path: join(shots, 'shorts-review.png') });
    await app.evaluate(({ BrowserWindow }) => { const w = BrowserWindow.getAllWindows().find((x) => x.getMinimumSize()[0] >= 1000) ?? BrowserWindow.getAllWindows()[0]; const [mw, mh] = w.getMinimumSize(); w.setSize(mw, mh); });
    await win.waitForTimeout(400);
    await win.screenshot({ path: join(shots, 'shorts-review-min.png') });
    const fits = await win.evaluate(() => { const b = document.querySelector('[data-testid="make-shorts"]'); const p = document.querySelector('[data-testid="shorts-panel"]'); b.scrollIntoView(); const r = b.getBoundingClientRect(), q = p.getBoundingClientRect(); return r.left >= q.left - 1 && r.right <= q.right + 1 && r.height >= 40; });
    assert(fits, 'Make button fits the panel at the minimum window size and is 40 px tall');

    // 3. Make them: the long project does not change.
    const before = JSON.stringify(await doc(win));
    const chosen = s.moments.slice(0, 2).sort((a, b) => a.start - b.start);
    await win.click('[data-testid="make-shorts"]');
    await win.waitForSelector('[data-testid="shorts-done"]', { timeout: 300_000 });
    assert(JSON.stringify(await doc(win)) === before, 'the long project is unchanged');
    s = await state(win);
    assert(s.made.length === 2, `made ${s.made.length}`);
    const titleOf = (m) => (m.id === top2[0].id ? 'The one money habit' : m.title);
    for (const [i, m] of s.made.entries()) {
      const mo = chosen[i];
      assert(m.report.name === `Check short ${i + 1}: ${titleOf(mo)}`, `name ${m.report.name}`);
      assert(m.dir.startsWith(projects) && existsSync(join(m.dir, 'project.json')), `saved in the projects folder: ${m.dir}`);
      const saved = JSON.parse(readFileSync(join(m.dir, 'project.json'), 'utf8'));
      assert(saved.canvas.width === 1080 && saved.canvas.height === 1920, 'vertical');
      const caps = saved.lanes.find((l) => l.kind === 'captions').clips;
      assert(caps.length >= 15, `captions ${caps.length}`);
      const title = saved.lanes.find((l) => l.kind === 'titles').clips.find((c) => c.meta?.shortTitle);
      assert(title?.text.content === titleOf(mo) && title.start === 0, 'title on screen at the start');
      const shortWords = await win.evaluate((d) => globalThis.__directorAnalysis.timelineWords(d).map((w) => w.text).join(' '), saved);
      const srcWords = words.filter((w) => w.start >= mo.start && w.end <= mo.end).map((w) => w.text).join(' ');
      assert(norm(shortWords) === norm(srcWords), `short ${i + 1} says what the moment says`);
      assert(m.report.durationUs <= mo.end - mo.start && m.report.durationUs >= 0.6 * (mo.end - mo.start), `length ${m.report.durationUs} for a ${mo.end - mo.start} moment`);
      assert(m.report.reframed + m.report.centered > 0, 'camera framed for vertical');
      assert(saved.markers.some((k) => k.data?.sourceStart === mo.start), 'provenance marker');
    }
    notes.push(`made 2 shorts: ${s.made.map((m) => `${(m.report.durationUs / 1e6).toFixed(1)} s, ${m.report.captions} captions, ${m.report.reframed ? 'face' : 'centred'}`).join('; ')}`);
    await win.screenshot({ path: join(shots, 'shorts-done-min.png') });

    // 4. The exports: vertical files as long as the shorts.
    await win.waitForFunction((ids) => ids.every((id) => ['done', 'error', 'cancelled'].includes(globalThis.__directorExport.jobs().find((j) => j.id === id)?.status)), s.made.map((m) => m.exportJobId), { timeout: 900_000, polling: 500 });
    const jobs = await win.evaluate((ids) => ids.map((id) => { const j = globalThis.__directorExport.jobs().find((x) => x.id === id); return { status: j.status, error: j.error, path: j.path, loudness: j.result?.loudness }; }), s.made.map((m) => m.exportJobId));
    for (const [i, j] of jobs.entries()) {
      assert(j.status === 'done', `export ${i + 1}: ${j.status} ${j.error ?? ''}`);
      assert(j.path.startsWith(exportDir), 'in the export folder');
      const v = ffprobe(j.path).streams.find((x) => x.codec_type === 'video');
      assert(v.width === 1080 && v.height === 1920, `export ${v.width}x${v.height}`);
      const d = Number(v.duration);
      assert(Math.abs(d - s.made[i].report.durationUs / 1e6) <= 0.1, `export ${d} s vs short ${s.made[i].report.durationUs / 1e6} s`);
      assert(j.loudness && Math.abs(j.loudness.integrated + 14) <= 1.5, `loudness ${JSON.stringify(j.loudness)}`);
    }
    notes.push(`exported both at 1080x1920 (${jobs.map((j) => basename(j.path)).join(', ')})`);

    // 5. Move one to the Trash, then Undo.
    const second = s.made[1];
    await win.click(`[data-dir="${second.dir}"] [data-testid="trash-short"]`);
    await win.waitForSelector(`[data-dir="${second.dir}"] [data-testid="restore-short"]`);
    assert(!existsSync(second.dir) && readdirSync(trash).some((n) => n.endsWith(basename(second.dir))), 'moved to the (test) Trash');
    await win.click(`[data-dir="${second.dir}"] [data-testid="restore-short"]`);
    await win.waitForFunction((name) => globalThis.__directorShorts.state().made.some((m) => m.report.name === name && !m.trashed), second.report.name);
    s = await state(win);
    const back = s.made.find((m) => m.report.name === second.report.name);
    assert(existsSync(join(back.dir, 'project.json')), 'Undo saved it again');
    notes.push('Trash and Undo');

    // 6. Open a short, then go back to the long video.
    await win.click(`[data-dir="${s.made[0].dir}"] [data-testid="open-short"]`);
    await win.waitForFunction((name) => globalThis.__directorProject().doc?.name === name, s.made[0].report.name, { timeout: 30_000 });
    const open = await doc(win);
    assert(open.canvas.width === 1080 && open.canvas.height === 1920, 'the opened short is vertical');
    await win.click('text=Back to "Check"');
    await win.waitForFunction(() => globalThis.__directorProject().doc?.name === 'Check', null, { timeout: 30_000 });
    notes.push('opened a short and went back');

    // 7. The agent tools, as an MCP client sees them.
    const { client } = await mcpConnect(win, { name: 'shorts-check' });
    await call(win, 'agent:setMode', { mode: 'auto' });
    const found = await must(client, 'find_moments', { count: 2 });
    assert(found.moments.length === 2 && found.moments[0].why.length > 0, 'find_moments over MCP');
    const m0 = found.moments[0];
    const dry = await must(client, 'make_shorts', { shorts: [{ start: m0.start, end: m0.end, title: 'Agent short' }], dryRun: true });
    assert(dry.dryRun && dry.shorts[0].duration > 20, 'dry run');
    const listed = (await call(win, 'project:list', {})).length;
    const madeByAgent = await must(client, 'make_shorts', { shorts: [{ start: m0.start, end: m0.end, title: 'Agent short' }], hookTitle: false });
    assert(madeByAgent.shorts[0].name === 'Check short 3: Agent short', `numbering continues: ${madeByAgent.shorts[0].name}`);
    assert(existsSync(join(madeByAgent.shorts[0].project, 'project.json')) && (await call(win, 'project:list', {})).length === listed + 1, 'agent short saved');
    const bad = await tool(client, 'make_shorts', { shorts: [{ start: 10, end: 9999 }] });
    assert(/inside the timeline/.test(bad.error ?? ''), `bad range: ${JSON.stringify(bad).slice(0, 200)}`);
    await client.close();
    notes.push('find_moments and make_shorts over MCP');
    return `${unit}; ${notes.join('; ')}; screenshots in ${shots}`;
  } finally { await app.close(); }
}
