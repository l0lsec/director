// Motion-graphic ideas from what was said: a number becomes a stat, "first, second, third" a list, "then ... then"
// a flow of steps, two or more "label is number" pairs a bar chart. Each idea keeps when it was said and the words
// it came from, so it can be placed at that moment and checked against the transcript. Pure.
import { MOTION_INFO, MOTION_LOOK, formatStat, motionFromText, motionProblems, parseNumber } from './motion';
import type { MotionSpec, MotionType } from './schema/project';

export interface IdeaWord { text: string; start: number; end: number; /** Where it is in its source file, when known (a word cut in two keeps one). */ srcStart?: number }
export interface MotionIdea {
  type: MotionType;
  spec: MotionSpec;
  /** When the words it came from are said (timeline microseconds). */
  start: number;
  end: number;
  /** Those words. */
  said: string;
  /** Why it was suggested, in plain words. */
  why: string;
}

interface Sent { start: number; end: number; words: string[]; text: string }

const PAUSE = 700_000;
const ORDINAL = /^(first|firstly|second|secondly|third|thirdly|fourth|fifth|sixth|one|two|three|four|five|six|[1-6][.)]?)[,:.]?$/i;
const NUMBERED = /^number$/i;
const STEP = /^(then|next|after|finally|lastly|and)[,]?$/i;
const COUNTED = /\b(\d|two|three|four|five|six)\s+(\w+\s+)?(rules|things|ways|steps|tips|reasons|habits|mistakes|lessons|ideas|questions|parts|apps|tools|secrets|signs)\b/i;
const PAIR = /([A-Za-z][A-Za-z' ]{0,30}?)\s+(?:was|is|were|are|cost|costs|at|got|gets|took|takes|came to|comes to|went to|had|has)\s+(?:about\s+|around\s+|nearly\s+|over\s+)?([$\u20ac\u00a3]?\d[\d,]*(?:\.\d+)?\s?(?:%|k|K|million|thousand)?)/g;

function sentencesOf(words: IdeaWord[]): Sent[] {
  const out: Sent[] = [];
  let cur: IdeaWord[] = [];
  const flush = () => { if (cur.length) out.push({ start: cur[0]!.start, end: cur[cur.length - 1]!.end, words: cur.map((w) => w.text), text: cur.map((w) => w.text).join(' ') }); cur = []; };
  words.forEach((w, i) => {
    cur.push(w);
    const next = words[i + 1];
    if (/[.!?]["')\]]*$/.test(w.text) || !next || next.start - w.end >= PAUSE) flush();
  });
  return out;
}

const clean = (s: string) => s.replace(/^[\s,;:-]+|[\s,;:.!?-]+$/g, '').replace(/\s+/g, ' ');
const cap = (s: string) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);
/** At most n words, for a box or a bullet. */
const words = (s: string, n: number) => { const w = clean(s).split(' '); return w.length > n ? `${w.slice(0, n).join(' ')}` : w.join(' '); };

/** The sentence with its leading ordinal ("First,", "Number two:", "3.") taken off, or null when it does not start with one. */
function afterOrdinal(s: Sent): string | null {
  const [a, b] = s.words;
  if (!a) return null;
  if (NUMBERED.test(a) && b && ORDINAL.test(b)) return s.words.slice(2).join(' ');
  // "Two people came" is not an ordinal; "First," "Second:" and "3." are.
  if (ORDINAL.test(a) && !/^(one|two|three|four|five|six)$/i.test(a)) return s.words.slice(1).join(' ');
  return null;
}

function idea(type: MotionType, spec: MotionSpec, from: Sent[], why: string): MotionIdea | null {
  if (motionProblems(spec).length) return null;
  return { type, spec, start: from[0]!.start, end: from[from.length - 1]!.end, said: from.map((s) => s.text).join(' '), why };
}

/** Ideas for motion graphics from timeline words, in time order, at most `max`. Overlapping ideas keep the richer one. */
export function motionIdeas(input: IdeaWord[], max = 12): MotionIdea[] {
  // A word that straddles a cut can come once from each clip; keep one.
  const sorted = [...input].sort((a, b) => a.start - b.start).filter((w, i, all) => {
    const p = all[i - 1];
    return !(p && p.text === w.text && (w.start < p.end || (w.srcStart != null && w.srcStart === p.srcStart)));
  });
  const ss = sentencesOf(sorted);
  const used = new Set<number>();
  const found: MotionIdea[] = [];

  // Lists: a run of sentences that start with ordinals, with the sentence before as the heading when it counts them.
  for (let i = 0; i < ss.length; i++) {
    if (used.has(i)) continue;
    const items: string[] = [];
    let j = i;
    while (j < ss.length && items.length < 6) { const rest = afterOrdinal(ss[j]!); if (rest == null) break; items.push(cap(words(rest, 7))); j++; }
    if (items.length >= 2) {
      const head = i > 0 && !used.has(i - 1) && (COUNTED.test(ss[i - 1]!.text) || /:$/.test(ss[i - 1]!.text)) ? i - 1 : -1;
      const title = head >= 0 ? cap(words(ss[head]!.text, 8)) : undefined;
      const from = ss.slice(head >= 0 ? head : i, j);
      const made = idea('list', { ...MOTION_LOOK, type: 'list', ...(title ? { title } : {}), items: items.filter(Boolean).map((text) => ({ text })) }, from, `Lists ${items.length} points`);
      if (made) { found.push(made); for (let k = head >= 0 ? head : i; k < j; k++) used.add(k); i = j - 1; }
    }
  }

  // Flows: "X, then Y, then Z" in one sentence, or sentences that carry on with "then", "next", "finally".
  for (let i = 0; i < ss.length; i++) {
    if (used.has(i)) continue;
    const parts = ss[i]!.text.split(/,?\s+(?:and\s+)?then\s+/i).map((p) => clean(p.replace(/^(first|firstly)\s+/i, '')));
    if (parts.length >= 3 && parts.every((p) => p && p.split(' ').length <= 10)) {
      const made = idea('flow', { ...MOTION_LOOK, type: 'flow', items: parts.slice(0, 5).map((p) => ({ text: cap(words(p, 5)) })) }, [ss[i]!], `Walks through ${Math.min(5, parts.length)} steps`);
      if (made) { found.push(made); used.add(i); continue; }
    }
    let j = i + 1;
    const steps = [ss[i]!.text.replace(/^(first|firstly),?\s+/i, '')];
    while (j < ss.length && steps.length < 5 && !used.has(j) && STEP.test(ss[j]!.words[0] ?? '') && !/^and$/i.test(ss[j]!.words[0] ?? '')) { steps.push(ss[j]!.words.slice(/^after$/i.test(ss[j]!.words[0]!) && /^that,?$/i.test(ss[j]!.words[1] ?? '') ? 2 : 1).join(' ')); j++; }
    if (steps.length >= 3 && /^(first|firstly)\b/i.test(ss[i]!.text) || steps.length >= 3 && STEP.test(ss[i + 1]?.words[0] ?? '') && STEP.test(ss[i + 2]?.words[0] ?? '')) {
      const made = idea('flow', { ...MOTION_LOOK, type: 'flow', items: steps.map((p) => ({ text: cap(words(p, 5)) })) }, ss.slice(i, j), `Walks through ${steps.length} steps`);
      if (made) { found.push(made); for (let k = i; k < j; k++) used.add(k); i = j - 1; }
    }
  }

  // Bars: two or more "label is number" pairs in a sentence (or two sentences running on).
  for (let i = 0; i < ss.length; i++) {
    if (used.has(i)) continue;
    for (const span of [[i], [i, i + 1]]) {
      if (span.some((k) => k >= ss.length || used.has(k))) continue;
      // Two sentences only join when each brings at least one labelled number.
      if (span.length > 1 && span.some((k) => ![...ss[k]!.text.matchAll(PAIR)].length)) continue;
      const text = span.map((k) => ss[k]!.text).join(' ');
      const pairs = [...text.matchAll(PAIR)].map((m) => ({ label: cap(words(m[1]!.replace(/^(and|but|the|our|my|your|while|whereas)\s+/i, ''), 3)), n: parseNumber(m[2]!) })).filter((p) => p.label && p.n);
      if (pairs.length < 2) continue;
      const first = pairs[0]!.n!;
      const made = idea('bars', { ...MOTION_LOOK, type: 'bars', items: pairs.slice(0, 6).map((p) => ({ text: p.label, value: Math.max(0, p.n!.value) })), ...(first.prefix ? { prefix: first.prefix } : {}), ...(first.suffix ? { suffix: first.suffix } : {}) }, span.map((k) => ss[k]!), `Compares ${Math.min(6, pairs.length)} numbers`);
      if (made) { found.push(made); for (const k of span) used.add(k); break; }
    }
  }

  // Stats: a sentence with a number worth counting up to (a unit, a decimal, or 10 and over).
  for (let i = 0; i < ss.length; i++) {
    if (used.has(i)) continue;
    const s = ss[i]!;
    const n = parseNumber(s.text);
    if (!n || !(n.prefix || n.suffix || n.decimals > 0 || n.value >= 10) || /^(19|20)\d\d$/.test(String(n.value))) continue;
    const spec = motionFromText(s.text.replace(/[.!?]+$/, ''));
    if (spec.type !== 'stat') continue;
    const label = spec.label ? words(spec.label, 9) : undefined;
    const made = idea('stat', { ...spec, ...(label ? { label } : {}) }, [s], `Says a number: ${formatStat(n.value, n)}`);
    if (made) { found.push(made); used.add(i); }
  }

  return found.sort((a, b) => a.start - b.start).slice(0, max);
}

/** One line for a list of ideas: "List at 0:12: Three rules (3 points)". */
export function ideaLabel(i: MotionIdea): string {
  return `${MOTION_INFO[i.type].label}: ${i.why.charAt(0).toLowerCase()}${i.why.slice(1)}`;
}
