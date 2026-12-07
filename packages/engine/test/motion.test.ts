import { describe, expect, it } from 'vitest';
import {
  motionFromText, motionProblems, parseNumber, defaultMotion, formatStat, motionSummary, MOTION_INFO, MOTION_LOOK, MOTION_TYPES, itemsToText, itemsFromText, convertMotion,
  ClipSchema, newClip, newProject, applyOps, validateProject, type MotionSpec,
} from '../src';

const pick = (m: MotionSpec) => ({ type: m.type, title: m.title, value: m.value, prefix: m.prefix, suffix: m.suffix, decimals: m.decimals, label: m.label, items: m.items });

describe('parseNumber', () => {
  it('reads the number and its units as written', () => {
    expect(parseNumber('73% of people')).toMatchObject({ value: 73, prefix: '', suffix: '%', decimals: 0 });
    expect(parseNumber('revenue hit $1.25M this year')).toMatchObject({ value: 1.25, prefix: '$', suffix: 'M', decimals: 2 });
    expect(parseNumber('10,000 subscribers')).toMatchObject({ value: 10000, suffix: '', decimals: 0 });
    expect(parseNumber('3x faster')).toMatchObject({ value: 3, suffix: 'x' });
    expect(parseNumber('2 million views')).toMatchObject({ value: 2, suffix: ' million' });
    expect(parseNumber('\u00a3450 saved')).toMatchObject({ value: 450, prefix: '\u00a3' });
    expect(parseNumber('no numbers here')).toBeNull();
    // A K must be a unit, not the start of a word.
    expect(parseNumber('5 kids')).toMatchObject({ value: 5, suffix: '' });
  });
});

describe('motionFromText', () => {
  it('makes a stat from one line with a number worth counting', () => {
    expect(pick(motionFromText('73% of people never save'))).toEqual({ type: 'stat', title: undefined, value: 73, prefix: undefined, suffix: '%', decimals: 0, label: 'of people never save', items: undefined });
    expect(pick(motionFromText('We grew to $1.2M in revenue'))).toMatchObject({ type: 'stat', value: 1.2, prefix: '$', suffix: 'M', decimals: 1, label: 'We grew to in revenue' });
    expect(motionFromText('Saved 10,000 hours').value).toBe(10000);
  });

  it('keeps small bare numbers as a title', () => {
    expect(pick(motionFromText('3 tips to save money'))).toMatchObject({ type: 'title', title: '3 tips to save money' });
    expect(pick(motionFromText('Stop typing plain prompts'))).toMatchObject({ type: 'title', title: 'Stop typing plain prompts' });
  });

  it('makes bars from label and value lines, with a heading when there is one', () => {
    const m = motionFromText('Where the money went\nRent: $1,400\nFood - $620\nApps = $310');
    expect(pick(m)).toMatchObject({ type: 'bars', title: 'Where the money went', prefix: '$', items: [{ text: 'Rent', value: 1400 }, { text: 'Food', value: 620 }, { text: 'Apps', value: 310 }] });
    expect(motionFromText('Before: 40%\nAfter: 85%')).toMatchObject({ type: 'bars', suffix: '%', items: [{ text: 'Before', value: 40 }, { text: 'After', value: 85 }] });
  });

  it('makes a flow from arrows, on one line or many', () => {
    expect(pick(motionFromText('Idea -> Script -> Record -> Edit'))).toMatchObject({ type: 'flow', items: [{ text: 'Idea' }, { text: 'Script' }, { text: 'Record' }, { text: 'Edit' }] });
    expect(motionFromText('How we ship\nPlan \u2192 Build\nTest => Release')).toMatchObject({ type: 'flow', title: 'How we ship', items: [{ text: 'Plan' }, { text: 'Build' }, { text: 'Test' }, { text: 'Release' }] });
    expect(motionFromText('a -> b -> c -> d -> e -> f -> g').items).toHaveLength(5);
  });

  it('makes a list from several lines, with a heading when a plain line leads three or more', () => {
    expect(pick(motionFromText('Three habits\n- Pay yourself first\n* Automate\n1. Review on Sunday'))).toMatchObject({ type: 'list', title: 'Three habits', items: [{ text: 'Pay yourself first' }, { text: 'Automate' }, { text: 'Review on Sunday' }] });
    const two = motionFromText('First point\nSecond point');
    expect(two).toMatchObject({ type: 'list', items: [{ text: 'First point' }, { text: 'Second point' }] });
    expect(two.title).toBeUndefined();
    expect(motionFromText(Array.from({ length: 9 }, (_, i) => `- point ${i}`).join('\n')).items).toHaveLength(6);
  });

  it('handles empty text and always produces a spec that passes validation and the schema', () => {
    expect(motionFromText('  \n ')).toMatchObject({ type: 'title', title: 'Your title' });
    const samples = ['73%', 'x', 'a\nb', 'Rent: 1\nFood: 2', 'a -> b', 'One\n- two\n- three', ''];
    for (const t of samples) {
      const m = motionFromText(t);
      expect(motionProblems(m), t).toEqual([]);
      expect(ClipSchema.safeParse(newClip({ kind: 'motion', start: 0, out: 1_000_000, motion: m })).success, t).toBe(true);
    }
  });
});

describe('motionProblems', () => {
  const base = { ...MOTION_LOOK };
  it('says what each type needs', () => {
    expect(motionProblems({ ...base, type: 'stat' })).toEqual(['a stat needs a number (value)']);
    expect(motionProblems({ ...base, type: 'title', title: ' ' })).toEqual(['a title needs words (title)']);
    expect(motionProblems({ ...base, type: 'list', items: [] })).toEqual(['a list takes 1 to 6 items (it has 0)']);
    expect(motionProblems({ ...base, type: 'bars', items: [{ text: 'a', value: 1 }] })).toEqual(['bars take 2 to 6 items (it has 1)']);
    expect(motionProblems({ ...base, type: 'bars', items: [{ text: 'a', value: 1 }, { text: 'b' }] })).toEqual(['every bar needs a value']);
    expect(motionProblems({ ...base, type: 'bars', items: [{ text: 'a', value: 0 }, { text: 'b', value: 0 }] })).toEqual(['at least one bar needs a value above 0']);
    expect(motionProblems({ ...base, type: 'flow', items: [{ text: 'a' }] })).toEqual(['a flow takes 2 to 5 steps (it has 1)']);
    expect(motionProblems({ ...base, type: 'list', items: [{ text: '  ' }] })).toEqual(['every item needs some text']);
  });
  it('every type has a working example', () => {
    for (const t of MOTION_TYPES) {
      const m = defaultMotion(t);
      expect(m.type).toBe(t);
      expect(motionProblems(m)).toEqual([]);
      expect(MOTION_INFO[t].description.length).toBeGreaterThan(20);
    }
  });
});

describe('formatting and storage', () => {
  it('formats a stat and summarizes each type in one line', () => {
    expect(formatStat(1234.5, { prefix: '$', suffix: 'K', decimals: 1 })).toBe('$1,234.5K');
    expect(formatStat(73, { suffix: '%' })).toBe('73%');
    expect(motionSummary(motionFromText('73% of people never save'))).toBe('73% of people never save');
    expect(motionSummary(motionFromText('Idea -> Edit'))).toBe('Idea -> Edit');
    expect(motionSummary(motionFromText('Money\nRent: $1,400\nFood: $620'))).toBe('Money: Rent $1,400; Food $620');
  });
  it('a project with a motion clip validates and round-trips', () => {
    let doc = newProject({ name: 'm' });
    const lane = doc.lanes.find((l) => l.kind === 'graphics')!.id;
    doc = applyOps(doc, [{ op: 'addClip', laneId: lane, clip: newClip({ id: 'mo', kind: 'motion', start: 0, out: 4_000_000, motion: defaultMotion('bars') }) }]).doc;
    expect(validateProject(doc)).toEqual([]);
    expect(validateProject(JSON.parse(JSON.stringify(doc)))).toEqual([]);
    expect(ClipSchema.safeParse({ ...newClip({ kind: 'motion', start: 0, out: 1 }), motion: { ...defaultMotion('stat'), type: 'pie' } }).success).toBe(false);
  });
});

describe('inspector helpers', () => {
  it('items round-trip through the one-per-line text', () => {
    const bars = motionFromText('Rent: 1400\nFood: 620');
    expect(itemsToText(bars)).toBe('Rent: 1400\nFood: 620');
    expect(itemsFromText('Rent: $1,400\n- Food = 620\nOther', 'bars')).toEqual([{ text: 'Rent', value: 1400 }, { text: 'Food', value: 620 }, { text: 'Other', value: 0 }]);
    expect(itemsFromText('a\n\n* b\n1. c', 'list')).toEqual([{ text: 'a' }, { text: 'b' }, { text: 'c' }]);
    expect(itemsFromText('1\n2\n3\n4\n5\n6\n7', 'flow')).toHaveLength(5);
  });
  it('converting between any two types always gives a valid graphic and keeps what carries over', () => {
    const look = { accent: '#123456', panel: 'none' as const };
    for (const from of MOTION_TYPES) for (const to of MOTION_TYPES) {
      const m = convertMotion({ ...defaultMotion(from), ...look }, to);
      expect(m.type).toBe(to);
      expect(motionProblems(m), `${from} -> ${to}`).toEqual([]);
      expect([m.accent, m.panel]).toEqual(['#123456', 'none']);
    }
    const bars = convertMotion(motionFromText('Steps\n- one\n- two\n- three'), 'bars');
    expect(bars).toMatchObject({ title: 'Steps', items: [{ text: 'one', value: 100 }, { text: 'two', value: 80 }, { text: 'three', value: 60 }] });
    expect(convertMotion(motionFromText('Rent: $1,400\nFood: $620'), 'stat')).toMatchObject({ value: 1400, prefix: '$', label: 'Rent' });
    expect(convertMotion(motionFromText('73% of people never save'), 'title').title).toBe('73% of people never save');
  });
});
