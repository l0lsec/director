import { formatStat, type MotionSpec } from '@director/engine';

/**
 * Where every part of a motion graphic is at a moment: a pure function of the spec, the time from the clip
 * start and the clip length (seconds), so preview, export and seeking always agree.
 */
export interface MotionFrame {
  /** The whole graphic: fades and settles in over ENTER, fades out over the last EXIT seconds. */
  alpha: number;
  scale: number;
  /** Heading (list, bars, flow) progress 0..1. */
  heading: number;
  /** Per item (list rows, title words, bars, flow boxes) progress 0..1. */
  items: number[];
  /** Flow: arrow i joins box i and i + 1, progress 0..1. */
  arrows: number[];
  /** Bars: each bar's length as a share of the widest (0..1), and the value shown on it. */
  bars: Array<{ fraction: number; shown: string }>;
  /** Stat: the number shown now; its label and underline progress. */
  stat: { shown: string; label: number; underline: number } | null;
  /** Title: the highlight sweeping under the last line, 0..1. */
  highlight: number;
}

export const ENTER = 0.35;
export const EXIT = 0.35;

const clamp01 = (x: number) => (x <= 0 ? 0 : x >= 1 ? 1 : x);
export const easeOutCubic = (x: number) => 1 - Math.pow(1 - clamp01(x), 3);
export const easeOutBack = (x: number) => { const k = clamp01(x); return 1 + 2.2 * Math.pow(k - 1, 3) + 1.2 * Math.pow(k - 1, 2); };

/** Start times for n elements that must all have arrived `settle` seconds before the exit begins. */
function stagger(n: number, first: number, maxStep: number, dur: number, each: number, settle = 0.5): number[] {
  const exit = Math.min(EXIT, dur / 3);
  const room = Math.max(0, dur - exit - settle - each - first);
  const step = n > 1 ? Math.min(maxStep, room / (n - 1)) : 0;
  return Array.from({ length: n }, (_, i) => first + i * step);
}

export function motionFrame(m: MotionSpec, t: number, dur: number): MotionFrame {
  const exit = Math.min(EXIT, dur / 3), enter = Math.min(ENTER, dur / 3);
  const inP = easeOutCubic(t / enter);
  const outP = clamp01((dur - t) / exit);
  const f: MotionFrame = { alpha: Math.min(inP, outP), scale: 0.94 + 0.06 * easeOutBack(t / enter), heading: easeOutCubic((t - 0.1) / 0.35), items: [], arrows: [], bars: [], stat: null, highlight: 0 };
  const items = m.items ?? [];
  switch (m.type) {
    case 'stat': {
      const p = easeOutCubic((t - 0.15) / 0.9);
      const v = m.value ?? 0;
      const shown = p >= 1 ? v : Math.round(v * p * 10 ** (m.decimals ?? 0)) / 10 ** (m.decimals ?? 0);
      f.stat = { shown: formatStat(shown, m), label: easeOutCubic((t - 0.55) / 0.35), underline: easeOutCubic((t - 0.35) / 0.6) };
      break;
    }
    case 'list': {
      const starts = stagger(items.length, 0.4, 0.45, dur, 0.35);
      f.items = starts.map((s) => easeOutCubic((t - s) / 0.35));
      break;
    }
    case 'title': {
      const words = (m.title ?? '').split(/\s+/).filter(Boolean);
      const starts = stagger(words.length, 0.08, 0.12, dur, 0.25, 0.9);
      f.items = starts.map((s) => clamp01((t - s) / 0.25));
      const last = (starts[starts.length - 1] ?? 0) + 0.25;
      f.highlight = easeOutCubic((t - last) / 0.4);
      break;
    }
    case 'bars': {
      const starts = stagger(items.length, 0.3, 0.15, dur, 0.8);
      const max = Math.max(1e-9, ...items.map((i) => i.value ?? 0));
      f.items = starts.map((s) => easeOutCubic((t - s) / 0.25));
      f.bars = items.map((it, i) => {
        const p = easeOutCubic((t - starts[i]!) / 0.8);
        const v = it.value ?? 0;
        const shown = p >= 1 ? v : Math.round(v * p * 10 ** (m.decimals ?? 0)) / 10 ** (m.decimals ?? 0);
        return { fraction: (v / max) * p, shown: formatStat(shown, m) };
      });
      break;
    }
    case 'flow': {
      // Box, then the arrow to the next box, then that box: a chain.
      const n = items.length;
      const exitAt = dur - exit - 0.5;
      const step = n > 1 ? Math.min(0.6, Math.max(0.1, (exitAt - 0.3 - 0.3) / (n - 1))) : 0;
      f.items = Array.from({ length: n }, (_, i) => easeOutCubic((t - (0.3 + i * step)) / 0.3));
      f.arrows = Array.from({ length: Math.max(0, n - 1) }, (_, i) => clamp01((t - (0.3 + i * step + step * 0.4)) / (step * 0.55)));
      break;
    }
  }
  return f;
}
