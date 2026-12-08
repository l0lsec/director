import { describe, expect, it } from 'vitest';
import { sentences, learnAudience, BASE_SCORE, type MomentWord } from '@director/analysis';
import { ClaudeClient, ReplayTransport, ClaudeError, PrivacyError, pickMoments, normalizeMoments, momentsPrompt, plainDashes, MOMENTS_SYSTEM, type ClaudeResponse, type CallRecord } from '../src';

/** Paragraphs of timed words (same shape as the analysis tests): word length sets its duration. */
function talk(paragraphs: string[][]) {
  const words: MomentWord[] = [];
  const spans: Array<{ first: number; last: number; start: number; end: number }> = [];
  let t = 1_000_000;
  for (const p of paragraphs) {
    const first = words.length;
    p.forEach((sentence, si) => {
      for (const text of sentence.split(/\s+/)) { const d = Math.round((0.22 + 0.028 * text.length) * 1e6); words.push({ text, start: t, end: t + d }); t += d + 80_000; }
      if (si < p.length - 1) t += 300_000;
    });
    spans.push({ first, last: words.length - 1, start: words[first]!.start, end: words[words.length - 1]!.end });
    t += 1_300_000;
  }
  return { words, spans };
}
const BODY = [
  'We tracked every purchase for three weeks and wrote the totals in a notebook.',
  'The pattern showed up almost right away once the numbers were on paper.',
  'Small daily spending added up to more than the rent by the end of the month.',
  'Nothing about it felt expensive in the moment, which is exactly the trap.',
  'Writing it down made every choice visible instead of automatic.',
  'After that the plan for the next month almost wrote itself.',
];
const { words, spans } = talk([
  ['Um so yeah welcome back to the channel.', ...BODY, 'Anyway let us get into it.'],
  ['Why do most people never save any money at all?', ...BODY, "That's why a plan written on Sunday beats any app."],
  ['And then we kept changing the plan.', ...BODY, 'It took a while.'],
  ["Here's the biggest mistake I made with my first three clients.", ...BODY, 'Charge for the result, not the hours.'],
]);
const sec = (us: number) => us / 1e6;
const o = { count: 3, minSec: 25, maxSec: 45 };

const reply = (moments: unknown[]): ClaudeResponse => ({ model: 'claude-opus-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify({ moments }) }], usage: { input_tokens: 4000, output_tokens: 300 } });
const client = (rec: Record<string, ClaudeResponse | ClaudeResponse[]>, records: CallRecord[] = []) => { const t = new ReplayTransport(rec); return { t, c: new ClaudeClient(t, 'claude-opus-5-5', (r) => records.push(r)) }; };

const audience = learnAudience([
  ...['a', 'b', 'c'].map((id, i) => ({ id, title: `Q${i}`, views: 80000 + i * 1000, parts: [{ label: 'Opens with a question', points: 12 }], durationSec: 40 })),
  ...['d', 'e', 'f'].map((id, i) => ({ id, title: `N${i}`, views: 4000 + i * 100, parts: [{ label: 'Opens with a number', points: 6 }], durationSec: 40 })),
]);

describe('Claude moment picking', () => {
  it('tells Claude what this audience watched, and scores its picks with it', async () => {
    const p = momentsPrompt(words, o, undefined, audience);
    expect(p).toContain("What this creator's audience watched, from 6 posted shorts");
    expect(p).toMatch(/Did better:\n- Opens with a question: \d+(\.\d)?x the views \(3 posts with it, 3 without\)/);
    expect(p).toMatch(/Did worse:\n- Opens with a number: 0(\.\d)?x the views/);
    expect(p).not.toMatch(/[\u2014\u2013]/);
    expect(momentsPrompt(words, o)).not.toContain('audience');
    const p1 = spans[1]!;
    const { c } = client({ moments: reply([{ start: sec(p1.start), end: sec(p1.end), title: 'Why nobody saves', reason: 'Question hook.' }]) });
    const r = await pickMoments(c, { words, options: o, audience });
    const fan = r.moments[0]!.parts.find((x) => x.label.startsWith('Your audience'))!;
    expect(fan.points).toBeGreaterThan(0);
    expect(r.moments[0]!.score).toBe(Math.max(0, Math.min(100, BASE_SCORE + r.moments[0]!.parts.reduce((n, x) => n + x.points, 0))));
  });

  it('sends timed sentences and the asked range, text only', () => {
    const p = momentsPrompt(words, o, 'Money tips for freelancers');
    const ss = sentences(words);
    expect(p).toContain(`${ss.length} sentences`);
    expect(p).toContain(`[${sec(ss[1]!.start).toFixed(2)}-${sec(ss[1]!.end).toFixed(2)}] ${ss[1]!.text}`);
    expect(p).toContain('Pick up to 3 moments, each between 25 and 45 seconds long');
    expect(p).toContain("The creator's goal: Money tips for freelancers");
    expect(MOMENTS_SYSTEM).not.toMatch(/[\u2014\u2013]/);
  });

  it('snaps picks to whole sentences, keeps Claude order, trims long ones and drops bad ones with reasons', async () => {
    const p1 = spans[1]!, p3 = spans[3]!;
    const mid = (i: number) => sec((words[i]!.start + words[i]!.end) / 2);
    const records: CallRecord[] = [];
    const { c, t } = client({ moments: reply([
      // 0: paragraph 3, but starting and ending mid-sentence
      { start: mid(p3.first + 2), end: mid(p3.last - 2), title: 'Biggest mistake \u2014 first clients', reason: 'Strong confession with a clear lesson \u2014 stands alone.' },
      // 1: paragraph 1 exactly
      { start: sec(p1.start), end: sec(p1.end), title: 'Why nobody saves', reason: 'Question hook and a takeaway.' },
      // 2: overlaps paragraph 1
      { start: sec(p1.start) + 5, end: sec(p1.end) + 3, title: 'Dup', reason: 'x' },
      // 3: far too short
      { start: sec(spans[2]!.start), end: sec(spans[2]!.start) + 2, title: 'Short', reason: 'x' },
      // 4: no speech (the gap after the last word)
      { start: sec(words[words.length - 1]!.end) + 1, end: sec(words[words.length - 1]!.end) + 40, title: 'Silence', reason: 'x' },
      // 5: paragraphs 0 to 2: too long, trimmed to whole sentences inside 45 s
      { start: sec(spans[0]!.start), end: sec(spans[2]!.end), title: 'Everything', reason: 'x' },
    ]) }, records);
    const r = await pickMoments(c, { words, options: o });
    expect(t.log[0]!.task).toBe('moments');
    expect(t.log[0]!.request.output_config.effort).toBe('medium');
    expect(records).toHaveLength(1);
    expect(r.moments.map((m) => m.title)).toEqual(['Biggest mistake: first clients', 'Why nobody saves', 'Everything']);
    expect(r.moments[0]!.reason).toBe('Strong confession with a clear lesson: stands alone.');
    const ss = sentences(words);
    for (const m of r.moments) {
      expect(m.source).toBe('claude');
      expect(ss.some((x) => x.first === m.firstWord)).toBe(true);
      expect(ss.some((x) => x.last === m.lastWord)).toBe(true);
      expect(m.score).toBe(Math.max(0, Math.min(100, BASE_SCORE + m.parts.reduce((n, x) => n + x.points, 0))));
    }
    // Widened to whole sentences: paragraph 3 from its first sentence to its last.
    expect([r.moments[0]!.firstWord, r.moments[0]!.lastWord]).toEqual([p3.first, p3.last]);
    expect([r.moments[1]!.firstWord, r.moments[1]!.lastWord]).toEqual([p1.first, p1.last]);
    // Trimmed: starts at paragraph 0, ends on a sentence end, within 45 s.
    expect(r.moments[2]!.firstWord).toBe(spans[0]!.first);
    expect(r.moments[2]!.durationSec).toBeLessThanOrEqual(45);
    expect(r.dropped.map((d) => [d.index, d.reason.split(/[ ,]/)[0]])).toEqual([[2, 'overlaps'], [3, 'only'], [4, 'no']]);
    expect(r.dropped[0]!.reason).toBe('overlaps moment 2');
  });

  it('caps the count and fills an empty title from the first line', () => {
    const p1 = spans[1]!, p3 = spans[3]!;
    const r = normalizeMoments(words, [
      { start: sec(p1.start), end: sec(p1.end), title: '  ', reason: '' },
      { start: sec(p3.start), end: sec(p3.end), title: 'Two', reason: 'r' },
    ], { ...o, count: 1 });
    expect(r.moments).toHaveLength(1);
    expect(r.moments[0]!.title).toBe('Why do most people never save any money');
    expect(r.moments[0]!.reason).toBeUndefined();
    expect(r.dropped).toEqual([{ index: 1, reason: 'more than the 1 asked for' }]);
  });

  it('replaces dashes with plain punctuation', () => {
    expect(plainDashes('A \u2014 B')).toBe('A: B');
    expect(plainDashes('Ends with \u2013')).toBe('Ends with');
    expect(plainDashes('No dash')).toBe('No dash');
  });

  it('fails plainly on output it cannot read and never sends a file path', async () => {
    const bad = await pickMoments(client({ moments: { ...reply([]), content: [{ type: 'text', text: '{"moments": "nope"}' }] } }).c, { words, options: o }).catch((e) => e);
    expect(bad).toBeInstanceOf(ClaudeError);
    expect((bad as ClaudeError).code).toBe('INVALID_OUTPUT');
    const leaky = [...words.slice(0, 5), { text: '/Users/alex/Movies/take.mov', start: words[5]!.start, end: words[5]!.end }];
    const { c, t } = client({ moments: reply([]) });
    const err = await pickMoments(c, { words: leaky, options: o }).catch((e) => e);
    expect(err).toBeInstanceOf(PrivacyError);
    expect(t.log).toHaveLength(0);
  });
});
