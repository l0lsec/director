import { describe, expect, it } from 'vitest';
import { motionIdeas, ideaLabel, type IdeaWord } from '../src';

const S = 1_000_000;
/** Sentences said one after another: 0.35 s a word, 0.4 s between sentences, a 1.5 s pause where a line is empty. */
function said(lines: string[]): IdeaWord[] {
  const out: IdeaWord[] = [];
  let t = 0.5 * S;
  for (const line of lines) {
    if (!line) { t += 1.5 * S; continue; }
    for (const w of line.split(' ')) { out.push({ text: w, start: Math.round(t), end: Math.round(t + 0.3 * S) }); t += 0.35 * S; }
    t += 0.4 * S;
  }
  return out;
}
const at = (words: IdeaWord[], text: string) => words.find((w) => w.text === text)!.start;

describe('motionIdeas', () => {
  it('turns a number worth counting into a stat, at the moment it is said', () => {
    const w = said(['We looked at the money side first.', '73% of people never save a single dollar.', 'That number surprised me.']);
    const [i, ...rest] = motionIdeas(w);
    expect(rest).toEqual([]);
    expect(i!.type).toBe('stat');
    expect(i!.spec).toMatchObject({ type: 'stat', value: 73, suffix: '%', label: 'of people never save a single dollar' });
    expect(i!.start).toBe(at(w, '73%'));
    expect(i!.said).toBe('73% of people never save a single dollar.');
    expect(i!.why).toBe('Says a number: 73%');
    expect(ideaLabel(i!)).toBe('Stat: says a number: 73%');
  });

  it('makes a list from "first, second, third", with the counting sentence as its heading', () => {
    const w = said(['Here are 3 rules I use for every video.', 'First, keep the opening line under ten words.', 'Second, cut every pause.', 'Third, end on one clear lesson.']);
    const [i] = motionIdeas(w);
    expect(i!.spec).toMatchObject({ type: 'list', title: 'Here are 3 rules I use for every', items: [{ text: 'Keep the opening line under ten words' }, { text: 'Cut every pause' }, { text: 'End on one clear lesson' }] });
    expect([i!.start, i!.why]).toEqual([at(w, 'Here'), 'Lists 3 points']);
    expect(motionIdeas(w)).toHaveLength(1);
  });

  it('makes a flow from steps in one sentence or carried on with then and finally', () => {
    const one = motionIdeas(said(['We write the script, then record it, then edit, then post it.']));
    expect(one[0]!.spec).toMatchObject({ type: 'flow', items: [{ text: 'We write the script' }, { text: 'Record it' }, { text: 'Edit' }, { text: 'Post it' }] });
    const run = motionIdeas(said(['First we pick one idea.', 'Then we write it down.', 'Next we film it.', 'Finally we post it.']));
    expect(run[0]!.spec).toMatchObject({ type: 'flow', items: [{ text: 'We pick one idea' }, { text: 'We write it down' }, { text: 'We film it' }, { text: 'We post it' }] });
    expect(run[0]!.why).toBe('Walks through 4 steps');
  });

  it('makes bars from two or more labelled numbers', () => {
    const [i] = motionIdeas(said(['Rent was $1,400 and food was $620 while apps were $310.']));
    expect(i!.spec).toMatchObject({ type: 'bars', prefix: '$', items: [{ text: 'Rent', value: 1400 }, { text: 'Food', value: 620 }, { text: 'Apps', value: 310 }] });
    expect(i!.why).toBe('Compares 3 numbers');
  });

  it('reads a word that straddles a cut once', () => {
    const w = said(['Here are 3 rules.', 'First, ship weekly.', 'Second, keep it short.', 'Third, end on a lesson.']);
    const k = w.findIndex((x) => x.text === 'Third,');
    // Cut in two at a clip edge: the halves touch and share the source time.
    const a = { ...w[k]!, end: w[k]!.start + 100_000, srcStart: 5 }, b = { ...w[k]!, start: w[k]!.start + 100_000, srcStart: 5 };
    const twice = [...w.slice(0, k), a, b, ...w.slice(k + 1)];
    expect(motionIdeas(twice)[0]!.spec.items!.map((i) => i.text)).toEqual(['Ship weekly', 'Keep it short', 'End on a lesson']);
  });

  it('leaves out years, small plain numbers and sentences that only start with a number word', () => {
    expect(motionIdeas(said(['In 2019 we moved to a new studio.', 'We had 3 cameras.', 'Two people came to help.', 'It went well.']))).toEqual([]);
    expect(motionIdeas([])).toEqual([]);
  });

  it('keeps ideas in time order, caps how many, and every one can be drawn', () => {
    const w = said(['Here are 3 rules.', 'First, ship weekly.', 'Second, keep it short.', 'Third, end on a lesson.', '', '40% of viewers leave in 3 seconds.', '', 'Rent was 1400 and food was 620.', '', 'Plan it, then shoot it, then cut it.']);
    const all = motionIdeas(w);
    expect(all.map((i) => i.type)).toEqual(['list', 'stat', 'bars', 'flow']);
    for (let k = 1; k < all.length; k++) expect(all[k]!.start).toBeGreaterThan(all[k - 1]!.start);
    expect(motionIdeas(w, 2)).toHaveLength(2);
  });
});
