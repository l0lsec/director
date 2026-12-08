import { describe, expect, it } from 'vitest';
import { sentences, findMoments, scoreRange, snapMoment, titleFrom, learnAudience, BASE_SCORE, MOMENT_LENGTHS, type MomentWord, type PostOutcome } from '../src';

/**
 * A synthetic talk: paragraphs of sentences, each word timed from its length, short gaps between
 * words, longer ones between sentences and paragraphs. Returns the words and where each paragraph is.
 */
function talk(paragraphs: string[][], o: { sentenceGap?: number; paragraphGap?: number } = {}) {
  const words: MomentWord[] = [];
  const spans: Array<{ first: number; last: number; start: number; end: number }> = [];
  let t = 1_000_000;
  for (const p of paragraphs) {
    const first = words.length;
    p.forEach((sentence, si) => {
      for (const text of sentence.split(/\s+/)) {
        const d = Math.round((0.22 + 0.028 * text.length) * 1e6);
        words.push({ text, start: t, end: t + d });
        t += d + 80_000;
      }
      if (si < p.length - 1) t += (o.sentenceGap ?? 0.3) * 1e6;
    });
    spans.push({ first, last: words.length - 1, start: words[first]!.start, end: words[words.length - 1]!.end });
    t += (o.paragraphGap ?? 1.3) * 1e6;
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
const para = (hook: string, end: string, body = BODY) => [hook, ...body, end];

const PARAGRAPHS = [
  // 0: a weak, rambling start
  para('Um so yeah welcome back to the channel and uh today is going to be a long one.', 'Anyway let us just get into it I guess.'),
  // 1: strong: a question hook and a takeaway
  para('Why do most people never save any money at all?', "That's why a plan written on Sunday beats any budgeting app."),
  // 2: starts mid-thought
  para('And then the other part of it was that we kept changing the plan.', 'It took a while to settle.'),
  // 3: strong: "here's" hook with a number and a takeaway
  para("Here's the biggest mistake I made with my first three clients.", 'The lesson is simple: charge for the result, not the hours.'),
  // 4: points back and trails off
  para('It was kind of the same as before, more or less, with the numbers.', 'But we kept going'),
];

describe('sentences', () => {
  it('splits at terminal punctuation, long pauses and run-ons', () => {
    const words: MomentWord[] = [];
    let t = 0;
    const say = (s: string, gapAfter = 100_000) => { for (const w of s.split(' ')) { words.push({ text: w, start: t, end: t + 300_000 }); t += 300_000 + 100_000; } t += gapAfter - 100_000; };
    say('This is one.');
    say('Is this two?');
    say('no punctuation but a long pause', 900_000);
    say(Array.from({ length: 45 }, (_, i) => (i === 30 ? 'word,' : 'word')).join(' '));
    const ss = sentences(words);
    expect(ss.map((x) => x.text.split(' ').length)).toEqual([3, 3, 6, 31, 14]);
    expect(ss.map((x) => x.complete)).toEqual([true, true, false, false, false]);
    expect(ss[1]!.first).toBe(3);
    expect(ss[1]!.start).toBe(words[3]!.start);
    expect(ss[1]!.end).toBe(words[5]!.end);
  });
  it('handles an empty transcript', () => {
    expect(sentences([])).toEqual([]);
    expect(findMoments([], { count: 3, minSec: 10, maxSec: 20 })).toEqual([]);
  });
});

describe('titleFrom', () => {
  it('drops a leading connective, keeps a question mark, caps at eight words', () => {
    expect(titleFrom('And so here is the thing about money.')).toBe('Here is the thing about money');
    expect(titleFrom('Why do most people never save?')).toBe('Why do most people never save?');
    expect(titleFrom('One two three four five six seven eight nine ten.')).toBe('One two three four five six seven eight');
    expect(titleFrom('"quoted start," she said.')).toBe('Quoted start," she said');
  });
});

describe('findMoments', () => {
  const { words, spans } = talk(PARAGRAPHS);
  const o = { count: 3, minSec: 25, maxSec: 45 };
  const picks = findMoments(words, o);

  it('returns non-overlapping whole-sentence moments inside the length range, best first', () => {
    expect(picks.length).toBe(3);
    const ss = sentences(words);
    for (const m of picks) {
      expect(m.durationSec).toBeGreaterThanOrEqual(o.minSec);
      expect(m.durationSec).toBeLessThanOrEqual(o.maxSec);
      expect(ss.some((x) => x.first === m.firstWord)).toBe(true);
      expect(ss.some((x) => x.last === m.lastWord)).toBe(true);
      expect(m.start).toBe(words[m.firstWord]!.start);
      expect(m.end).toBe(words[m.lastWord]!.end);
    }
    for (let i = 0; i < picks.length; i++) for (let j = i + 1; j < picks.length; j++) {
      expect(picks[i]!.end <= picks[j]!.start || picks[j]!.end <= picks[i]!.start).toBe(true);
      expect(picks[i]!.score).toBeGreaterThanOrEqual(picks[j]!.score);
    }
  });

  it('ranks the paragraphs with a hook and a takeaway first and skips mid-thought starts', () => {
    // The two strong paragraphs, start to end, are the top two picks.
    const top = picks.slice(0, 2).map((m) => [m.firstWord, m.lastWord]).sort((a, b) => a[0]! - b[0]!);
    expect(top).toEqual([[spans[1]!.first, spans[1]!.last], [spans[3]!.first, spans[3]!.last]]);
    expect(picks.slice(0, 2).map((m) => m.title).sort()).toEqual(["Here's the biggest mistake I made with my", 'Why do most people never save any money']);
    expect(picks.slice(0, 2).map((m) => m.hook).sort()).toEqual([PARAGRAPHS[3]![0], PARAGRAPHS[1]![0]]);
    for (const m of picks) expect(['and', 'but', 'so'].includes(m.text.split(' ')[0]!.toLowerCase())).toBe(false);
    const q = picks.find((m) => m.firstWord === spans[1]!.first)!;
    expect(q.parts.map((p) => p.label)).toEqual(expect.arrayContaining(['Opens with a question', 'Ends on a complete sentence', 'Ends on a takeaway ("thats why")']));
  });

  it('explains every score: base plus the parts', () => {
    const ss = sentences(words);
    for (const m of picks) expect(m.score).toBe(Math.max(0, Math.min(100, BASE_SCORE + m.parts.reduce((n, p) => n + p.points, 0))));
    // A window that starts on "And" is marked down by name.
    const r = scoreRange(words, ss, spans[2]!.first, spans[2]!.last, o);
    expect(r.parts.find((p) => p.label.startsWith('Starts mid-thought'))?.points).toBe(-18);
    const trailing = scoreRange(words, ss, spans[4]!.first, spans[4]!.last, o);
    expect(trailing.parts.map((p) => p.label)).toEqual(expect.arrayContaining(['Ends mid-sentence', 'Starts by pointing back ("It")']));
  });

  it('is deterministic and respects count and range', () => {
    expect(findMoments(words, o)).toEqual(picks);
    expect(findMoments(words, { ...o, count: 1 })).toEqual([picks[0]]);
    expect(findMoments(words, { count: 5, minSec: 400, maxSec: 500 })).toEqual([]);
    expect(findMoments(words, { count: 5, minSec: 30, maxSec: 20 })).toEqual([]);
    for (const k of Object.values(MOMENT_LENGTHS)) for (const m of findMoments(words, { count: 9, ...k })) {
      expect(m.durationSec).toBeGreaterThanOrEqual(k.minSec);
      expect(m.durationSec).toBeLessThanOrEqual(k.maxSec);
    }
  });

  it('keeps a part whole: it prefers ending at a long pause to stopping a few sentences early', () => {
    // Three parts, sentences 0.6 s apart, parts 1.5 s apart; the middle part runs about 50 s with no takeaway at its end.
    const plain = [...BODY, BODY[0]!];
    const t3 = talk([para('So that was the first part of it.', 'Okay.'), ["Here's the biggest mistake I made with my first three clients.", ...plain, 'Charge for the result, not the hours.'], para('It was the same as before.', 'Fine.')], { sentenceGap: 0.6, paragraphGap: 1.5 });
    const mid = t3.spans[1]!;
    const len = (mid.end - mid.start) / 1e6;
    expect(len).toBeGreaterThan(45);
    expect(len).toBeLessThan(60);
    const [best] = findMoments(t3.words, { count: 1, minSec: 30, maxSec: 60 });
    expect([best!.firstWord, best!.lastWord]).toEqual([mid.first, mid.last]);
    expect(best!.parts.map((p) => p.label)).toEqual(expect.arrayContaining(['Starts after a long pause (a new topic)', 'Ends before a long pause (the topic ends)']));
  });

  it('scales to an hour of speech', () => {
    const many = Array.from({ length: 90 }, (_, i) => PARAGRAPHS[i % PARAGRAPHS.length]!);
    const long = talk(many).words;
    expect(long[long.length - 1]!.end / 1e6).toBeGreaterThan(3400);
    const t0 = performance.now();
    const r = findMoments(long, { count: 10, minSec: 30, maxSec: 60 });
    expect(performance.now() - t0).toBeLessThan(3000);
    expect(r.length).toBe(10);
  });
});

describe('snapMoment', () => {
  const { words, spans } = talk(PARAGRAPHS);
  it('snaps a range to word boundaries, or out to whole sentences', () => {
    const w = words[spans[1]!.first + 3]!, z = words[spans[1]!.first + 20]!;
    const mid = (x: MomentWord) => Math.round((x.start + x.end) / 2);
    const m = snapMoment(words, mid(w), mid(z))!;
    expect(m.firstWord).toBe(spans[1]!.first + 3);
    expect(m.lastWord).toBe(spans[1]!.first + 20);
    expect(m.start).toBe(w.start);
    expect(m.end).toBe(z.end);
    const wide = snapMoment(words, mid(w), mid(z), undefined, { toSentences: true, source: 'claude' })!;
    const ss = sentences(words);
    expect(wide.firstWord).toBe(spans[1]!.first);
    expect(ss.some((x) => x.last === wide.lastWord && x.first <= spans[1]!.first + 20)).toBe(true);
    expect(wide.source).toBe('claude');
  });
  it('returns null for an empty or reversed range or one with no words', () => {
    expect(snapMoment(words, 5e6, 5e6)).toBeNull();
    expect(snapMoment(words, 9e6, 5e6)).toBeNull();
    expect(snapMoment(words, 0, 500_000)).toBeNull();
    expect(snapMoment([], 0, 9e9)).toBeNull();
  });
});

describe('moments ranked by what the audience watched', () => {
  const { words, spans } = talk(PARAGRAPHS);
  const o = { count: 2, minSec: 25, maxSec: 45 };
  // Paragraph 1 opens with a question, paragraph 3 with a number ("first three clients"); both open with a strong line.
  const Q = { label: 'Opens with a question', points: 12 }, STRONG = { label: 'Opens with a number', points: 6 };
  const post = (id: string, views: number, parts: PostOutcome['parts']): PostOutcome => ({ id, title: id, views, parts, durationSec: 40 });
  const favouring = (good: PostOutcome['parts'][number], bad: PostOutcome['parts'][number]) => learnAudience([
    post('g1', 90000, [good]), post('g2', 80000, [good]), post('g3', 85000, [good]), post('b1', 4000, [bad]), post('b2', 5000, [bad]), post('b3', 4500, [bad]),
  ]);
  const top = (ms: ReturnType<typeof findMoments>) => ms[0]!.firstWord;

  it('adds a "Your audience" part that moves the moments this audience watched to the top, and keeps the sum honest', () => {
    const plain = findMoments(words, o);
    expect(plain.every((m) => !m.parts.some((p) => p.label.startsWith('Your audience')))).toBe(true);
    const strong = findMoments(words, o, favouring(STRONG, Q));
    const question = findMoments(words, o, favouring(Q, STRONG));
    expect(top(strong)).toBe(spans[3]!.first);
    expect(top(question)).toBe(spans[1]!.first);
    const fan = strong[0]!.parts.find((p) => p.label.startsWith('Your audience'))!;
    expect(fan.points).toBeGreaterThan(0);
    expect(fan.label).toMatch(/^Your audience \(most like "g\d" \d+k and "g\d" \d+k views; typical \d+k\)$/);
    const q = strong.find((m) => m.firstWord === spans[1]!.first);
    if (q) expect(q.parts.find((p) => p.label.startsWith('Your audience'))!.points).toBeLessThan(0);
    for (const m of [...strong, ...question]) expect(m.score).toBe(Math.max(0, Math.min(100, BASE_SCORE + m.parts.reduce((n, p) => n + p.points, 0))));
  });

  it('changes nothing until the model is ready, and snaps Claude ranges with it too', () => {
    const notYet = learnAudience([post('g1', 90000, [Q]), post('b1', 4000, [STRONG])]);
    expect(findMoments(words, o, notYet)).toEqual(findMoments(words, o));
    const m = snapMoment(words, spans[1]!.start, spans[1]!.end, o, { audience: favouring(Q, STRONG) })!;
    expect(m.parts.at(-1)!.label).toMatch(/^Your audience \(most like "g\d"/);
  });
});
