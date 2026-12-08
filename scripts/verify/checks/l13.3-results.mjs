import { assert, vitest, fixture } from '../lib.mjs';
import { launchEditor, addToTimeline } from '../edit-lib.mjs';
import { mcpConnect, call } from '../swipe-lib.mjs';
import { must } from '../agent-lib.mjs';

// Ship and learn in the real app: shorts made from the Shorts panel appear under Results; the numbers typed for
// them are checked (a bad entry is refused and kept), saved to the brand's library, and once five posts have views
// Director shows what the audience watched (each effect opens the posts behind it) and the next Find scores moments
// with a "Your audience" part. Removing a post offers Undo. An MCP agent reads and logs results too.
const S = 1_000_000;

/** A talk with paragraphs that open differently: a question, a number, a plain statement. Timed words, microseconds. */
function talk() {
  const paragraphs = [
    ['Why do people never finish the projects they start?', 'Most of us stop when the first version looks worse than we imagined.', 'The fix is to ship something small every single week.', 'Momentum beats talent when the work is visible to other people.', "That's why the small weekly habit wins in the end."],
    ['Here are 3 rules I use for every single video.', 'First keep the opening line under ten words so people stay.', 'Second cut every pause that is longer than half a second.', 'Third end on one clear lesson people can repeat to a friend.', 'The lesson is simple: short, tight, and one idea.'],
    ['The studio was quiet on Tuesday morning when we started.', 'We set up the lights and checked the sound twice.', 'The coffee machine broke halfway through the session.', 'Everyone laughed and we kept recording anyway.', 'It was a long day but a good one.'],
    ['Would you rather post every day or post your best work once a week?', 'Daily posts teach you faster because the feedback comes every morning.', 'Weekly posts give each idea the time it needs to land.', 'Most creators I know do better with a steady rhythm.', "That's why a schedule you can keep beats an ambitious one."],
  ];
  const words = [];
  let t = 1 * S;
  for (const p of paragraphs) {
    for (const sentence of p) {
      for (const text of sentence.split(' ')) { const d = Math.round((0.22 + 0.028 * text.length) * S); words.push({ text, start: t, end: t + d }); t += d + 80_000; }
      t += 300_000;
    }
    t += 1_300_000;
  }
  return words;
}

export default async function () {
  const unit = [
    vitest(['packages/library/test/posts.test.ts'], { min: 4 }), vitest(['packages/analysis/test/audience.test.ts'], { min: 6 }), vitest(['packages/agent/test/posts.test.ts'], { min: 4 }),
  ].join('; ');
  const { app, win } = await launchEditor({ preset: 'vertical-1080' });
  const notes = [];
  try {
    const words = talk();
    const [voice] = await win.evaluate(async (p) => (await globalThis.__directorLibrary.importPaths([p])).map((m) => m.id), fixture('longform.wav'));
    await addToTimeline(win, voice, 0, 'voice');
    await win.evaluate(({ voice, words }) => globalThis.__directorProjectApply([{ op: 'setMeta', patch: { transcript: [{ mediaId: voice, language: 'en', words }] } }], 'transcript'), { voice, words });
    const posts = () => win.evaluate(async () => globalThis.__directorLib.lib('posts.list', await globalThis.__directorLib.activeBrand()));

    // 1. Make three shorts from the panel; they appear under Results with no numbers yet.
    await win.click('[data-group="ai"]');
    await win.click('[data-panel="shorts"]');
    await win.waitForSelector('[data-testid="shorts-panel"]');
    await win.evaluate(() => globalThis.__directorShorts.find({ count: 3, length: 'short', picker: 'local' }));
    await win.waitForSelector('[data-testid="make-shorts"]');
    const firstFind = await win.evaluate(() => globalThis.__directorShorts.state().moments.map((m) => m.parts.map((p) => p.label)));
    assert(firstFind.every((ps) => !ps.some((l) => l.startsWith('Your audience'))), 'no audience part before any results');
    await win.click('[data-testid="make-shorts"]');
    await win.waitForSelector('[data-testid="shorts-done"]', { timeout: 120_000 });
    await win.waitForFunction(() => document.querySelectorAll('[data-testid="post-row"]').length === 3);
    let ps = await posts();
    assert(ps.length === 3 && ps.every((p) => !p.logged && p.features.parts.length > 0 && p.projectDir && p.durationUs > 0), `recorded with what they were made from: ${JSON.stringify(ps.map((p) => [p.title, p.features.parts.length]))}`);
    assert(/Type in the views of 5 more posted shorts/.test(await win.textContent('[data-testid="audience-needed"]')), 'says how many more are needed');
    notes.push(`3 shorts recorded with their score parts (${ps.map((p) => p.features.parts.length).join(', ')} parts)`);

    // 2. A bad number is refused with a plain message, the typed text stays, nothing is saved.
    const row = (i) => `[data-testid="post-row"]:nth-of-type(${i + 1})`;
    const rows = await win.$$('[data-testid="post-row"]');
    const firstViews = await rows[0].$('[data-testid="post-views"]');
    assert(await (await rows[0].$('[data-testid="post-save"]')).isDisabled(), 'Save is disabled until something is typed');
    await firstViews.fill('12x');
    await (await rows[0].$('[data-testid="post-save"]')).click();
    await win.waitForSelector('[data-testid="post-error"]');
    assert(/Views must be a number, like 12400 or 12.4k\. What you typed is still there\./.test(await win.textContent('[data-testid="post-error"]')), 'plain error');
    assert(await firstViews.inputValue() === '12x', 'input kept');
    assert((await posts()).every((p) => p.views == null), 'nothing saved');

    // 3. Good numbers for all three ("12.4k" reads as 12400; Enter saves).
    const typed = [['12.4k', '46'], ['3,100', '22'], ['2900', '']];
    for (let i = 0; i < 3; i++) {
      const r = (await win.$$('[data-testid="post-row"]'))[i];
      await (await r.$('[data-testid="post-views"]')).fill(typed[i][0]);
      await (await r.$('[data-testid="post-watchPct"]')).fill(typed[i][1]);
      await (await r.$('[data-testid="post-views"]')).press('Enter');
      await win.waitForFunction((i) => !document.querySelectorAll('[data-testid="post-row"]')[i]?.querySelector('[data-testid="post-save"]')?.textContent?.startsWith('Sav'), i).catch(() => {});
    }
    await win.waitForFunction(async () => (await globalThis.__directorLib.lib('posts.list', await globalThis.__directorLib.activeBrand())).filter((p) => p.logged).length === 3);
    ps = await posts();
    const views = Object.fromEntries(ps.map((p) => [p.title, p.views]));
    assert(Object.values(views).sort((a, b) => a - b).join() === '2900,3100,12400', `saved views: ${JSON.stringify(views)}`);
    assert(ps.some((p) => p.watchPct === 46), 'watched percent saved');
    const toast = await win.evaluate(() => [...document.querySelectorAll('.toast')].map((t) => t.textContent).join(' | '));
    assert(/2 more and Director starts learning from them/.test(toast), `toast: ${toast}`);

    // 4. Two older posts (made before, logged elsewhere) bring it to five: question openers did 4x better.
    await win.evaluate(async () => {
      const b = await globalThis.__directorLib.activeBrand();
      const q = [{ label: 'Opens with a question', points: 12 }, { label: 'Ends on a complete sentence', points: 8 }];
      const plain = [{ label: 'Ends on a complete sentence', points: 8 }];
      const a = await globalThis.__directorLib.lib('posts.add', b, { title: 'Older: what would you change?', durationUs: 25e6, features: { parts: q } });
      const c = await globalThis.__directorLib.lib('posts.add', b, { title: 'Older: a day in the studio', durationUs: 27e6, features: { parts: plain } });
      await globalThis.__directorLib.lib('posts.update', b, a.id, { views: 40000 });
      await globalThis.__directorLib.lib('posts.update', b, c.id, { views: 2500 });
      await globalThis.__directorResults.load();
    });
    ps = await posts();
    const model = await win.evaluate(() => globalThis.__directorResults.state().model);
    assert(model.ready && model.posts === 5, `ready with 5: ${JSON.stringify({ ready: model.ready, posts: model.posts })}`);
    await win.waitForSelector('[data-testid="audience-effect"]');
    const effects = await win.$$eval('[data-testid="audience-effect"]', (els) => els.map((e) => e.textContent));
    assert(effects.length === model.effects.length && effects.length > 0, `effects shown: ${effects.join(' / ')}`);
    // Each effect opens the posts behind it.
    const e0 = model.effects[0];
    await win.click('[data-testid="audience-effect"]:first-child button');
    const evidence = await win.$$eval('[data-testid="audience-evidence"] tr', (trs) => trs.map((t) => t.textContent));
    assert(evidence.length === e0.withPosts.length + e0.withoutPosts.length && evidence.every((t) => /views$/.test(t)), `evidence rows: ${evidence.join(' / ')}`);
    notes.push(`5 posts: ${model.effects.map((e) => `${e.trait} ${e.points > 0 ? '+' : ''}${e.points}`).join(', ')}; the first opens ${evidence.length} posts`);

    // 5. The next Find scores moments with a "Your audience" part, and the score still adds up.
    await win.evaluate(() => globalThis.__directorShorts.find({ count: 3, length: 'short', picker: 'local' }));
    const again = await win.evaluate(() => globalThis.__directorShorts.state().moments.map((m) => ({ score: m.score, parts: m.parts, hook: m.hook })));
    const fans = again.filter((m) => m.parts.some((p) => p.label.startsWith('Your audience')));
    assert(fans.length > 0, `a moment carries the audience part: ${JSON.stringify(again.map((m) => m.parts.map((p) => p.label)))}`);
    for (const m of again) assert(m.score === Math.max(0, Math.min(100, 40 + m.parts.reduce((n, p) => n + p.points, 0))), 'score is base plus parts');
    // Each audience part is exactly what the learned effects give that moment's own traits.
    const recomputed = await win.evaluate(() => {
      const { audiencePart } = globalThis.__directorAnalysis;
      const model = globalThis.__directorResults.state().model;
      return globalThis.__directorShorts.state().moments.map((m) => {
        const own = m.parts.filter((p) => !p.label.startsWith('Your audience'));
        return [audiencePart(model, own, m.durationSec)?.points ?? 0, m.parts.find((p) => p.label.startsWith('Your audience'))?.points ?? 0];
      });
    });
    assert(recomputed.every(([want, got]) => want === got), `audience parts match the effects: ${JSON.stringify(recomputed)}`);
    await win.click('[data-testid="moment-score"]');
    assert(/Your audience \(/.test(await win.textContent('[data-testid="moment-why"]')), 'the score breakdown shows it');
    notes.push(`next Find: ${fans.length} of ${again.length} moments carry "Your audience" (${fans.map((m) => m.parts.find((p) => p.label.startsWith('Your audience')).points).join(', ')} pts)`);

    // 6. Remove a post, then Undo from the toast.
    const before = (await posts()).length;
    await (await (await win.$$('[data-testid="post-row"]'))[0].$('[data-testid="post-remove"]')).click();
    await win.waitForFunction((n) => document.querySelectorAll('[data-testid="post-row"]').length === n - 1, before);
    await win.click('.toast-action');
    await win.waitForFunction((n) => document.querySelectorAll('[data-testid="post-row"]').length === n, before);
    assert((await posts()).length === before, 'Undo restores the post');

    // 7. An agent reads the results and logs a post.
    const { client } = await mcpConnect(win, { name: 'results-check' });
    await call(win, 'agent:setMode', { mode: 'auto' });
    const r = await must(client, 'get_post_results', {});
    assert(r.posts.length === before && r.audience.ready && r.audience.learned.length === model.effects.length, `agent read: ${JSON.stringify(r.audience).slice(0, 200)}`);
    const target = r.posts.find((p) => p.title === 'Older: a day in the studio');
    const l = await must(client, 'log_post_results', { post: target.id, views: 2600, likes: 90 });
    assert(l.post.views === 2600 && l.post.likes === 90, `agent log: ${JSON.stringify(l.post)}`);
    await client.close();
    notes.push('UI: bad entry refused and kept, Enter saves, remove with Undo; MCP get_post_results and log_post_results');
  } finally { await app.close(); }
  return `${unit}; ${notes.join('; ')}`;
}
