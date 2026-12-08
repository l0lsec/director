import { normalizeWord } from '@director/engine';
import { DEFAULT_FILLERS } from '../autocut';
import { audiencePart, type AudienceModel } from '../audience';

/**
 * Finding shorts in a long recording: the stretches of a transcript that stand on their own as a
 * 15 to 90 second video. Everything here is pure and works on timeline words (microseconds).
 */

export interface MomentWord { text: string; start: number; end: number }

export interface Sentence {
  /** Index of the first and last word (inclusive) in the word list. */
  first: number;
  last: number;
  start: number;
  end: number;
  text: string;
  /** Ends on . ! or ? (not cut off by a long pause or a word limit). */
  complete: boolean;
}

export interface MomentOptions {
  /** How many moments to return at most. */
  count: number;
  /** Shortest and longest moment, seconds of the original recording (before pauses are cut). */
  minSec: number;
  maxSec: number;
  /** Preferred length; default the middle of the range. */
  targetSec?: number;
}
export const DEFAULT_MOMENTS: MomentOptions = { count: 5, minSec: 30, maxSec: 60 };

/** The length ranges offered to people, in seconds. */
export const MOMENT_LENGTHS: Record<string, { label: string; minSec: number; maxSec: number }> = {
  short: { label: '15 to 30 s', minSec: 15, maxSec: 30 },
  medium: { label: '30 to 60 s', minSec: 30, maxSec: 60 },
  long: { label: '45 to 90 s', minSec: 45, maxSec: 90 },
};

/** One part of a moment's score, so the number can always be explained. */
export interface ScorePart { label: string; points: number }

export interface Moment {
  id: string;
  /** Timeline microseconds: the first word's start and the last word's end. */
  start: number;
  end: number;
  firstWord: number;
  lastWord: number;
  durationSec: number;
  /** A short title for the clip, from its first line (or from Claude). */
  title: string;
  /** The opening line. */
  hook: string;
  text: string;
  /** 0 to 100: BASE_SCORE plus the parts, clamped. */
  score: number;
  parts: ScorePart[];
  /** Who picked it: this Mac's scoring or Claude. */
  source: 'local' | 'claude';
  /** Claude's reason, when Claude picked it. */
  reason?: string;
}

export const BASE_SCORE = 40;
/** A pause this long (or the start or end of the recording) reads as a change of topic. */
export const TOPIC_BREAK = 1_200_000;

const TERMINAL = /[.!?]["'”’)\]]*$/;
const QUESTION = /\?["'”’)\]]*$/;
/** Words that make a clip start in the middle of a thought. */
const CONNECTIVES = new Set(['and', 'but', 'so', 'because', 'or', 'also', 'then', 'which', 'plus', 'anyway', 'although', 'though', 'however', 'cause']);
/** Words that point back at something said earlier. */
const POINTERS = new Set(['it', 'that', 'they', 'them', 'he', 'she', 'those', 'these', 'there']);
const HOOK_PHRASES = ['heres', 'here is', 'the secret', 'the truth', 'the problem', 'the mistake', 'the biggest', 'the best', 'the worst', 'most people', 'nobody', 'no one', 'stop', 'why', 'how to', 'how i', 'what if', 'if you', 'imagine', 'the reason', 'the one thing', 'the first', 'i learned', 'never', 'dont'];
const TAKEAWAY_PHRASES = ['thats why', 'the point is', 'bottom line', 'remember', 'the lesson', 'in short', 'which means', 'the key', 'so the', 'thats the', 'that is why', 'the takeaway', 'so if you', 'so next time'];
const STRONG_WORDS = new Set(['never', 'always', 'secret', 'mistake', 'mistakes', 'truth', 'actually', 'biggest', 'best', 'worst', 'nobody', 'everyone', 'wrong', 'stop', 'free', 'fastest', 'easiest', 'hardest', 'simple', 'instantly', 'changed']);
const NUMBER_WORDS = new Set(['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'hundred', 'thousand', 'million', 'billion', 'first', 'second', 'third']);

const norm = (w: string) => normalizeWord(w);
const s = (us: number) => us / 1e6;

/**
 * Split words into sentences: at . ! or ?, at a pause of `maxGap` or more, or after `maxWords` words
 * (a run-on is then broken at its last comma when there is one).
 */
export function sentences(words: MomentWord[], o: { maxGap?: number; maxWords?: number } = {}): Sentence[] {
  const maxGap = o.maxGap ?? 700_000, maxWords = o.maxWords ?? 40;
  const out: Sentence[] = [];
  let first = 0;
  const push = (a: number, b: number) => {
    const ws = words.slice(a, b + 1);
    out.push({ first: a, last: b, start: ws[0]!.start, end: ws[ws.length - 1]!.end, text: ws.map((w) => w.text).join(' '), complete: TERMINAL.test(ws[ws.length - 1]!.text) });
  };
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!;
    const next = words[i + 1];
    if (TERMINAL.test(w.text) || !next || next.start - w.end >= maxGap) { push(first, i); first = i + 1; continue; }
    if (i - first + 1 >= maxWords) {
      let cut = i;
      for (let k = i; k > first + 4; k--) if (/,$/.test(words[k]!.text)) { cut = k; break; }
      push(first, cut);
      first = cut + 1;
    }
  }
  return out;
}

const hasPhrase = (text: string, list: string[]) => {
  const t = ` ${text.toLowerCase().replace(/['’]/g, '').replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ')} `;
  return list.find((p) => t.includes(` ${p} `)) ?? null;
};

/** A title from a moment's first line: no leading connective, at most eight words, no trailing comma or period. */
export function titleFrom(hook: string, maxWords = 8): string {
  const ws = hook.trim().split(/\s+/).filter(Boolean);
  while (ws.length > 1 && CONNECTIVES.has(norm(ws[0]!))) ws.shift();
  // Keep a question mark; drop a trailing comma, period or the like (and any quote after it).
  const t = ws.slice(0, maxWords).join(' ').replace(/[.,;:!]+["'”’)\]]*$/, '').replace(/^["'“‘(]+/, '');
  return t ? t.charAt(0).toUpperCase() + t.slice(1) : 'Untitled moment';
}

/**
 * Score the words first..last (inclusive) as a stand-alone clip. Every point comes with a label, so
 * the score is BASE_SCORE plus the sum of the parts (clamped to 0..100).
 */
export function scoreRange(words: MomentWord[], sents: Sentence[], first: number, last: number, o: MomentOptions = DEFAULT_MOMENTS): { score: number; parts: ScorePart[] } {
  const parts: ScorePart[] = [];
  const add = (label: string, points: number) => { if (points) parts.push({ label, points }); };
  const a = words[first]!, b = words[last]!;
  const durSec = s(b.end - a.start);
  const inside = sents.filter((x) => x.first >= first && x.last <= last);
  const hook = inside[0] ?? { text: a.text, first, last: first, complete: false } as Sentence;
  const hookWords = hook.last - hook.first + 1;
  const lastSent = inside[inside.length - 1] ?? hook;
  const w0 = norm(a.text);

  // The opening line.
  if (QUESTION.test(words[hook.last]!.text)) add('Opens with a question', 12);
  const phrase = hasPhrase(hook.text, HOOK_PHRASES);
  if (phrase) add(`Opens with a strong line ("${phrase}")`, 10);
  if (words.slice(hook.first, hook.last + 1).some((w) => /\d/.test(w.text) || NUMBER_WORDS.has(norm(w.text)))) add('Opens with a number', 6);
  if (words.slice(hook.first, hook.last + 1).some((w) => ['you', 'your', 'youre'].includes(norm(w.text)))) add('Speaks to the viewer', 4);
  if (hookWords <= 14) add('Short first line', 4);
  else if (hookWords > 28) add('Long first line', -6);

  // Does it stand on its own?
  if (CONNECTIVES.has(w0)) add(`Starts mid-thought ("${a.text.replace(/[^\w']/g, '')}")`, -18);
  else if (POINTERS.has(w0)) add(`Starts by pointing back ("${a.text.replace(/[^\w']/g, '')}")`, -6);
  if (lastSent.complete) add('Ends on a complete sentence', 8);
  else add('Ends mid-sentence', -10);
  const take = hasPhrase(lastSent.text, TAKEAWAY_PHRASES);
  if (take) add(`Ends on a takeaway ("${take}")`, 8);
  if (QUESTION.test(b.text)) add('Ends on an open question', -3);
  const after = words[last + 1];
  if (after && CONNECTIVES.has(norm(after.text)) && after.start - b.end < 600_000) add(`The thought carries on after it ("${after.text.replace(/[^\w']/g, '')}")`, -6);

  // Clean edges. A long pause usually marks a change of topic, so a moment that sits between two is whole.
  const before = words[first - 1];
  const gapBefore = before ? a.start - before.end : Infinity, gapAfter = after ? after.start - b.end : Infinity;
  if (gapBefore >= TOPIC_BREAK) add('Starts after a long pause (a new topic)', 7);
  else if (gapBefore >= 500_000) add('Short pause before it', 2);
  if (gapAfter >= TOPIC_BREAK) add('Ends before a long pause (the topic ends)', 7);
  else if (gapAfter >= 500_000) add('Short pause after it', 2);

  // Pace and dead air.
  const ws = words.slice(first, last + 1);
  const speech = ws.reduce((n, w) => n + Math.max(0, w.end - w.start), 0);
  const wps = durSec > 0 ? ws.length / durSec : 0;
  if (wps >= 2 && wps <= 3.8) add('Lively pace', 6);
  else if (wps < 1.6) add('Slow, with long silences', -8);
  if (durSec > 0 && s(speech) / durSec < 0.6) add('A lot of dead air', -6);
  const fillers = new Set(DEFAULT_FILLERS);
  const fillerShare = ws.filter((w) => fillers.has(norm(w.text))).length / Math.max(1, ws.length);
  if (fillerShare > 0.06) add('Many filler words', -6);

  // Strong words anywhere in it.
  const strong = [...new Set(ws.map((w) => norm(w.text)).filter((w) => STRONG_WORDS.has(w)))];
  if (strong.length) add(`Strong words (${strong.slice(0, 3).map((w) => `"${w}"`).join(', ')})`, Math.min(8, strong.length * 2));

  // Length.
  const target = o.targetSec ?? (o.minSec + o.maxSec) / 2;
  // Any length in the range is fine; one near the middle is a little better (less than a whole thought).
  if (Math.abs(durSec - target) <= target * 0.25) add('Close to the target length', 3);

  const total = BASE_SCORE + parts.reduce((n, p) => n + p.points, 0);
  return { score: Math.max(0, Math.min(100, total)), parts };
}

function momentOf(words: MomentWord[], sents: Sentence[], first: number, last: number, o: MomentOptions, source: Moment['source'] = 'local', audience?: AudienceModel | null): Moment {
  let { score, parts } = scoreRange(words, sents, first, last, o);
  // What this creator's posted shorts say about moments like it.
  const fan = audiencePart(audience, parts, s(words[last]!.end - words[first]!.start));
  if (fan) { parts = [...parts, fan]; score = Math.max(0, Math.min(100, BASE_SCORE + parts.reduce((n, p) => n + p.points, 0))); }
  const hookSent = sents.find((x) => x.first >= first && x.last <= last);
  const hook = hookSent?.text ?? words.slice(first, Math.min(last, first + 12) + 1).map((w) => w.text).join(' ');
  const start = words[first]!.start, end = words[last]!.end;
  return {
    id: `mo_${Math.round(start / 1000).toString(36)}_${Math.round(end / 1000).toString(36)}`,
    start, end, firstWord: first, lastWord: last, durationSec: Math.round(s(end - start) * 100) / 100,
    title: titleFrom(hook), hook, text: words.slice(first, last + 1).map((w) => w.text).join(' '), score, parts, source,
  };
}

/**
 * The strongest stand-alone moments: every run of whole sentences between minSec and maxSec is scored,
 * then the best are taken greedily so none overlap. Highest score first.
 */
export function findMoments(words: MomentWord[], o: MomentOptions = DEFAULT_MOMENTS, audience?: AudienceModel | null): Moment[] {
  if (!words.length || o.count < 1 || o.maxSec < o.minSec) return [];
  const sents = sentences(words);
  const min = o.minSec * 1e6, max = o.maxSec * 1e6;
  const candidates: Moment[] = [];
  for (let i = 0; i < sents.length; i++) {
    for (let j = i; j < sents.length; j++) {
      const d = sents[j]!.end - sents[i]!.start;
      if (d > max) break;
      if (d >= min) candidates.push(momentOf(words, sents, sents[i]!.first, sents[j]!.last, o, 'local', audience));
    }
  }
  // Best first; on a tie, the length closest to the target, then the earlier one.
  const target = (o.targetSec ?? (o.minSec + o.maxSec) / 2) * 1e6;
  // Ranked on the unclamped total, so strong moments past 100 (and the audience's view of them) still order.
  const raw = (m: Moment) => BASE_SCORE + m.parts.reduce((n, p) => n + p.points, 0);
  candidates.sort((x, y) => raw(y) - raw(x) || Math.abs(x.end - x.start - target) - Math.abs(y.end - y.start - target) || x.start - y.start);
  const picked: Moment[] = [];
  for (const c of candidates) {
    if (picked.length >= o.count) break;
    if (picked.some((p) => c.start < p.end && p.start < c.end)) continue;
    picked.push(c);
  }
  return picked;
}

/**
 * Turn a time range (from a person or from Claude) into a moment on word boundaries. With `toSentences`
 * the range widens to the sentences it touches. Returns null when no word falls inside it.
 */
export function snapMoment(words: MomentWord[], startUs: number, endUs: number, o: MomentOptions = DEFAULT_MOMENTS, opts: { toSentences?: boolean; source?: Moment['source']; audience?: AudienceModel | null } = {}): Moment | null {
  if (!words.length || !(endUs > startUs)) return null;
  let first = words.findIndex((w) => w.end > startUs + 1);
  let last = -1;
  for (let i = words.length - 1; i >= 0; i--) if (words[i]!.start < endUs - 1) { last = i; break; }
  if (first < 0 || last < first) return null;
  const sents = sentences(words);
  if (opts.toSentences) {
    const sa = sents.find((x) => x.first <= first && x.last >= first);
    const sb = sents.find((x) => x.first <= last && x.last >= last);
    if (sa) first = sa.first;
    if (sb) last = sb.last;
  }
  return momentOf(words, sents, first, last, o, opts.source ?? 'local', opts.audience);
}
