import { describe, it, expect } from 'vitest';
import { learnAudience, audiencePart, traitsOf, traitOf, lengthTrait, describeEffect, outcomesFromPosts, similarity, AUDIENCE_MIN_POSTS, type PostOutcome } from '../src';

const Q = { label: 'Opens with a question', points: 12 };
const N = { label: 'Opens with a number', points: 6 };
const END = { label: 'Ends on a complete sentence', points: 8 };
const STRONG = (w: string) => ({ label: `Opens with a strong line ("${w}")`, points: 10 });
const post = (id: string, views: number | null, parts = [END], durationSec = 40): PostOutcome => ({ id, title: `Post ${id}`, views, parts, durationSec });

describe('traits', () => {
  it('drop the quoted example from a label and add a length bucket', () => {
    expect(traitOf('Opens with a strong line ("here\'s why")')).toBe('Opens with a strong line');
    expect(traitOf('Opens with a question')).toBe('Opens with a question');
    expect([lengthTrait(22), lengthTrait(30), lengthTrait(59.9), lengthTrait(75), lengthTrait(null)]).toEqual(['Under 30 s long', '30 to 60 s long', '30 to 60 s long', '60 s or longer', null]);
    expect(traitsOf([STRONG('the truth'), STRONG('here is why'), Q, { label: 'Your audience (x)', points: 5 }], 22)).toEqual(['Opens with a strong line', 'Opens with a question', 'Under 30 s long']);
  });
});

describe('similarity', () => {
  it('is shared traits over all traits', () => {
    expect([similarity(['a', 'b'], ['a', 'b']), similarity(['a', 'b'], ['b', 'c']), similarity(['a'], ['b']), similarity([], [])]).toEqual([1, 1 / 3, 0, 0]);
  });
});

describe('learnAudience', () => {
  it('waits for enough posts with views, and says how many', () => {
    const m = learnAudience([post('1', 1000), post('2', 2000), post('3', null), post('4', 500)]);
    expect([m.ready, m.posts, m.needed, m.effects]).toEqual([false, 3, AUDIENCE_MIN_POSTS, []]);
    expect(m.typicalViews).toBe(1000);
  });

  it('gives each trait points from how its posts did against the rest, with the posts behind it', () => {
    // Question openers got about 4x the views; length makes no difference (all 30 to 60 s).
    const posts = [post('a', 40000, [Q, END]), post('b', 32000, [Q, END]), post('c', 48000, [Q, END]), post('d', 9000, [END]), post('e', 11000, [N, END]), post('f', 10000, [N, END])];
    const m = learnAudience(posts);
    expect(m.ready).toBe(true);
    const q = m.effects.find((e) => e.trait === 'Opens with a question')!;
    expect(q.ratio).toBeGreaterThan(3.5);
    expect(q.ratio).toBeLessThan(4.5);
    // 6 * log2(~4) = 12, shrunk by k/(k+1.5) with k = 3*3/6 = 1.5: 6.
    expect(q.points).toBe(6);
    expect(q.withPosts.map((p) => p.id)).toEqual(['c', 'a', 'b']);
    expect(q.withoutPosts.map((p) => p.id)).toEqual(['e', 'f', 'd']);
    const n = m.effects.find((e) => e.trait === 'Opens with a number')!;
    expect(n.points).toBeLessThan(0);
    // A trait every post has, or only one has, teaches nothing.
    expect(m.effects.some((e) => e.trait === 'Ends on a complete sentence' || e.trait === '30 to 60 s long')).toBe(false);
    expect(m.effects[0]!.trait).toBe('Opens with a question');
    expect(describeEffect(q)).toBe(`Opens with a question: ${Math.round(q.ratio * 10) / 10}x the views (3 posts with it, 3 without)`);
  });

  it('shrinks a difference seen in few posts and caps it', () => {
    // The same 3.5x difference, seen in 2 against 3 posts and in 4 against 4.
    const few = learnAudience([post('a', 400, [Q]), post('b', 360, [Q]), post('c', 100), post('d', 120), post('e', 110)]);
    const many = learnAudience([...'abcdefgh'].map((id, i) => post(id, i < 4 ? [400, 360, 380, 390][i]! : [100, 120, 110, 105][i - 4]!, i < 4 ? [Q] : [END])));
    const pf = few.effects.find((e) => e.trait === 'Opens with a question')!.points, pm = many.effects.find((e) => e.trait === 'Opens with a question')!.points;
    expect(pf).toBeGreaterThan(0);
    expect(pf).toBeLessThan(pm);
    const huge = learnAudience([...'abcdefgh'].map((id, i) => post(id, i < 4 ? 1_000_000 : 100, i < 4 ? [Q] : [END])));
    expect(huge.effects.find((e) => e.trait === 'Opens with a question')!.points).toBe(10);
  });
});

describe('audiencePart', () => {
  const m = learnAudience([post('a', 40000, [Q, END]), post('b', 32000, [Q, END]), post('c', 48000, [Q, END]), post('d', 9000, [END]), post('e', 11000, [N, END]), post('f', 10000, [N, END])]);
  it('scores a moment by how the posts most like it did, naming them', () => {
    const p = audiencePart(m, [Q, END], 40)!;
    expect(p.points).toBeGreaterThan(0);
    expect(p.label).toBe('Your audience (most like "Post c" 48k and "Post a" 40k views; typical 20k)');
    const n = audiencePart(m, [N, END], 40)!;
    expect(n.points).toBeLessThan(0);
    expect(n.label).toMatch(/^Your audience \(most like "Post [ef]" 1\d\.?\d?k and "Post [ef]" 1\d\.?\d?k views/);
    // Nothing in common with any post: no part. Not ready or no model: no part.
    expect(audiencePart(m, [{ label: 'Lively pace', points: 6 }], 200)).toBeNull();
    expect(audiencePart(learnAudience([post('a', 1)]), [Q], 40)).toBeNull();
    expect(audiencePart(null, [Q], 40)).toBeNull();
  });

  it('does not add up traits that always come together', () => {
    // Every question post also had a takeaway, a short first line and a lively pace: four traits, one signal.
    const T = [{ label: 'Ends on a takeaway ("the lesson")', points: 8 }, { label: 'Short first line', points: 4 }, { label: 'Lively pace', points: 6 }];
    const rich = learnAudience([post('a', 40000, [Q, ...T]), post('b', 32000, [Q, ...T]), post('c', 48000, [Q, ...T]), post('d', 9000, [END]), post('e', 11000, [END]), post('f', 10000, [END])]);
    const lean = learnAudience([post('a', 40000, [Q]), post('b', 32000, [Q]), post('c', 48000, [Q]), post('d', 9000, [END]), post('e', 11000, [END]), post('f', 10000, [END])]);
    expect(rich.effects.length).toBeGreaterThan(lean.effects.length);
    expect(audiencePart(rich, [Q, ...T], 40)!.points).toBe(audiencePart(lean, [Q], 40)!.points);
  });

  it('reads library posts', () => {
    expect(outcomesFromPosts([{ id: 'p', title: 'T', views: 5, durationUs: 24e6, features: { parts: [Q] } }, { id: 'q', title: 'U', views: null, durationUs: null }])).toEqual([
      { id: 'p', title: 'T', views: 5, parts: [Q], durationSec: 24 }, { id: 'q', title: 'U', views: null, parts: [], durationSec: null },
    ]);
  });
});
