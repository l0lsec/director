import { describe, expect, it } from 'vitest';
import { defaultMotion, motionFromText, MOTION_TYPES, type MotionSpec } from '@director/engine';
import { motionFrame, ENTER, EXIT } from '../src/motion/timing';

const times = (dur: number, n = 200) => Array.from({ length: n + 1 }, (_, i) => (i / n) * dur);

describe('motion timing', () => {
  it('every type fades in, holds fully visible, and fades out to nothing', () => {
    for (const t of MOTION_TYPES) {
      const m = defaultMotion(t);
      expect(motionFrame(m, 0, 4).alpha, t).toBe(0);
      expect(motionFrame(m, 2, 4).alpha, t).toBe(1);
      expect(motionFrame(m, 2, 4).scale, t).toBeCloseTo(1, 6);
      expect(motionFrame(m, 4, 4).alpha, t).toBe(0);
      expect(motionFrame(m, 4 - EXIT / 2, 4).alpha, t).toBeCloseTo(0.5, 6);
      // Deterministic: the same moment gives the same frame.
      expect(motionFrame(m, 1.234, 4)).toEqual(motionFrame(m, 1.234, 4));
    }
  });

  it('list items, title words and flow boxes arrive in order and all land before the fade-out', () => {
    for (const m of [defaultMotion('list'), defaultMotion('title'), defaultMotion('flow'), motionFromText('- a\n- b\n- c\n- d\n- e\n- f')]) {
      for (const dur of [2, 4, 8]) {
        const first = (i: number) => times(dur).find((t) => motionFrame(m, t, dur).items[i]! > 0) ?? Infinity;
        const n = motionFrame(m, 0, dur).items.length;
        expect(n).toBeGreaterThan(1);
        for (let i = 1; i < n; i++) expect(first(i), `${m.type} item ${i} at ${dur}s`).toBeGreaterThanOrEqual(first(i - 1));
        expect(first(n - 1)).toBeGreaterThan(first(0));
        // Everything is in place before the graphic starts to fade.
        expect(motionFrame(m, dur - EXIT - 0.01, dur).items.every((p) => p === 1), `${m.type} at ${dur}s`).toBe(true);
      }
    }
  });

  it('the stat counts up from zero to exactly its value', () => {
    const m: MotionSpec = { ...motionFromText('$1,234.5K revenue'), type: 'stat' };
    expect(m.decimals).toBe(1);
    const shown = times(4).map((t) => motionFrame(m, t, 4).stat!.shown);
    expect(shown[0]).toBe('$0.0K');
    expect(shown[shown.length - 1]).toBe('$1,234.5K');
    const nums = shown.map((s) => Number(s.replace(/[^\d.]/g, '')));
    for (let i = 1; i < nums.length; i++) expect(nums[i]!).toBeGreaterThanOrEqual(nums[i - 1]!);
    expect(motionFrame(m, 1.1, 4).stat!.shown).toBe('$1,234.5K');
    expect(motionFrame(m, 0.5, 4).stat!.label).toBe(0);
    expect(motionFrame(m, 1.2, 4).stat!.label).toBe(1);
  });

  it('bars grow to lengths proportional to their values and show their values', () => {
    const m = motionFromText('Rent: $1,400\nFood: $700\nApps: $350\nFree: $0');
    const end = motionFrame(m, 3.5, 4);
    expect(end.bars.map((b) => b.fraction)).toEqual([1, 0.5, 0.25, 0]);
    expect(end.bars.map((b) => b.shown)).toEqual(['$1,400', '$700', '$350', '$0']);
    const mid = motionFrame(m, 0.6, 4).bars;
    expect(mid[0]!.fraction).toBeGreaterThan(0);
    expect(mid[0]!.fraction).toBeLessThan(1);
    expect(mid[0]!.fraction).toBeGreaterThan(mid[1]!.fraction);
  });

  it('flow arrows draw between their boxes: after the box before, done before the box after', () => {
    const m = motionFromText('a -> b -> c -> d');
    for (const dur of [3, 5]) {
      for (const t of times(dur)) {
        const f = motionFrame(m, t, dur);
        f.arrows.forEach((a, i) => {
          if (a > 0) expect(f.items[i]!, `arrow ${i} at ${t}`).toBeGreaterThan(0.5);
          if (f.items[i + 1]! > 0) expect(a, `box ${i + 1} at ${t}`).toBe(1);
        });
      }
    }
  });

  it('the title highlight sweeps only after the last word has landed', () => {
    const m = defaultMotion('title');
    for (const t of times(4)) {
      const f = motionFrame(m, t, 4);
      if (f.highlight > 0) expect(f.items[f.items.length - 1]).toBe(1);
    }
    expect(motionFrame(m, 3.5, 4).highlight).toBe(1);
  });

  it('a very short clip still shows everything', () => {
    for (const t of MOTION_TYPES) {
      const m = defaultMotion(t);
      const f = motionFrame(m, 0.9 - ENTER / 10, 0.9);
      expect(f.alpha, t).toBeGreaterThan(0);
    }
  });
});
