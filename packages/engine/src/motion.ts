import { MOTION_TYPES, type MotionSpec, type MotionType } from './schema/project';

/** What each motion graphic is, for menus, docs and agents. */
export const MOTION_INFO: Record<MotionType, { label: string; noun: string; description: string; example: string }> = {
  stat: { noun: 'stat', label: 'Stat', description: 'A big number that counts up, with a line under it', example: '73% of people never save' },
  list: { noun: 'list', label: 'List', description: 'A heading and up to six points that appear one by one', example: 'Three habits that work\n- Pay yourself first\n- Automate the boring part\n- Review every Sunday' },
  title: { noun: 'title', label: 'Title', description: 'Words that pop in one at a time, then a highlight sweeps under them', example: 'The one habit that changed everything' },
  bars: { noun: 'bar chart', label: 'Bars', description: 'A bar chart that grows to its values, two to six bars', example: 'Where the money went\nRent: 1400\nFood: 620\nApps: 310' },
  flow: { noun: 'flow', label: 'Flow', description: 'Two to five steps in boxes, joined by arrows that draw in order', example: 'Idea -> Script -> Record -> Edit -> Post' },
};

/** How a new motion graphic looks before anyone changes it. */
export const MOTION_LOOK: Pick<MotionSpec, 'color' | 'accent' | 'panel' | 'font' | 'scale'> = { color: '#ffffff', accent: '#f5b83d', panel: 'card', font: 'Inter', scale: 1 };

/** Default length of a motion clip on the timeline (microseconds). */
export const MOTION_DURATION = 4_000_000;

export function isMotionType(t: string): t is MotionType {
  return (MOTION_TYPES as readonly string[]).includes(t);
}

/** Why a spec cannot be drawn, in plain words; empty when it is fine. */
export function motionProblems(m: MotionSpec): string[] {
  const p: string[] = [];
  const items = (m.items ?? []).map((i) => ({ ...i, text: i.text.trim() }));
  if (items.some((i) => !i.text)) p.push('every item needs some text');
  switch (m.type) {
    case 'stat': if (m.value == null || !Number.isFinite(m.value)) p.push('a stat needs a number (value)'); break;
    case 'title': if (!m.title?.trim()) p.push('a title needs words (title)'); break;
    case 'list': if (items.length < 1 || items.length > 6) p.push(`a list takes 1 to 6 items (it has ${items.length})`); break;
    case 'bars':
      if (items.length < 2 || items.length > 6) p.push(`bars take 2 to 6 items (it has ${items.length})`);
      if (items.some((i) => i.value == null)) p.push('every bar needs a value');
      else if (items.length && Math.max(...items.map((i) => i.value!)) <= 0) p.push('at least one bar needs a value above 0');
      break;
    case 'flow': if (items.length < 2 || items.length > 5) p.push(`a flow takes 2 to 5 steps (it has ${items.length})`); break;
  }
  return p;
}

/** A number as written in text: "$1.2M", "73%", "10,000", "3x", "2 million". */
export interface ParsedNumber { value: number; prefix: string; suffix: string; decimals: number; index: number; length: number }

const NUMBER = /([$\u20ac\u00a3])?\s?(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)(\s?(?:%|x\b|\u00d7|[kKmMbB]\b|(?:thousand|million|billion)\b))?/;

export function parseNumber(text: string): ParsedNumber | null {
  const m = NUMBER.exec(text);
  if (!m) return null;
  const digits = m[2]!.replace(/,/g, '');
  const value = Number(digits);
  if (!Number.isFinite(value)) return null;
  const dot = digits.indexOf('.');
  const unit = (m[3] ?? '').trim();
  const suffix = !unit ? '' : /^(thousand|million|billion)$/.test(unit) ? ` ${unit}` : unit === '\u00d7' ? 'x' : unit;
  return { value, prefix: m[1] ?? '', suffix, decimals: dot >= 0 ? Math.min(3, digits.length - dot - 1) : 0, index: m.index, length: m[0].length };
}

const BULLET = /^\s*(?:[-*\u2022\u2023\u25e6]|\d{1,2}[.)])\s+/;
const ARROW = /\s*(?:->|=>|\u2192|\u27f6|\s>\s)\s*/;
/** "Label: 42", "Label - 42%", "Label = $1,200" */
const LABEL_VALUE = /^(.+?)\s*(?::|=|\s-\s|\s\u2013\s)\s*([$\u20ac\u00a3]?\s?[\d.,]+\s?(?:%|[kKmMbB])?)\s*$/;

const clean = (s: string) => s.replace(BULLET, '').replace(/\s+/g, ' ').trim();
const cap = (s: string, n: number) => (s.length > n ? s.slice(0, n).trimEnd() : s);

/**
 * Pick the motion graphic a piece of text describes and fill it in:
 * arrows make a flow, "label: number" lines make bars, several lines make a list, one line with a
 * number worth counting (a unit, a decimal or 10 and over) makes a stat, anything else a title.
 */
export function motionFromText(text: string): MotionSpec {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const base = { ...MOTION_LOOK };
  if (!lines.length) return { ...base, type: 'title', title: 'Your title' };

  // Flow: steps joined by arrows, on one line or one per line.
  const arrowLines = lines.filter((l) => ARROW.test(l));
  if (arrowLines.length) {
    const title = lines.length > 1 && !ARROW.test(lines[0]!) ? clean(lines[0]!) : undefined;
    const steps = (title ? lines.slice(1) : lines).flatMap((l) => l.split(ARROW)).map(clean).filter(Boolean).slice(0, 5);
    if (steps.length >= 2) return { ...base, type: 'flow', ...(title ? { title: cap(title, 200) } : {}), items: steps.map((s) => ({ text: cap(s, 120) })) };
  }

  // Bars: two or more "label: number" lines (a heading line may come first).
  const pairs = lines.map((l) => LABEL_VALUE.exec(clean(l)));
  const barLines = pairs.filter(Boolean);
  if (barLines.length >= 2) {
    const title = !pairs[0] ? clean(lines[0]!) : undefined;
    const items = pairs.filter((x): x is RegExpExecArray => !!x).slice(0, 6).map((x) => ({ text: cap(clean(x[1]!), 120), value: Math.max(0, parseNumber(x[2]!)?.value ?? 0) }));
    const first = parseNumber(barLines[0]![2]!);
    return { ...base, type: 'bars', ...(title ? { title: cap(title, 200) } : {}), items, ...(first?.prefix ? { prefix: first.prefix } : {}), ...(first?.suffix ? { suffix: first.suffix } : {}) };
  }

  // List: several lines; a first line without a bullet is the heading when others follow.
  if (lines.length >= 2) {
    const headed = !BULLET.test(lines[0]!) && lines.length >= 3;
    const items = (headed ? lines.slice(1) : lines).map(clean).filter(Boolean).slice(0, 6).map((t) => ({ text: cap(t, 120) }));
    return { ...base, type: 'list', ...(headed ? { title: cap(clean(lines[0]!), 200) } : {}), items };
  }

  // Stat: one line with a number worth counting up to.
  const line = lines[0]!;
  const n = parseNumber(line);
  if (n && (n.prefix || n.suffix || n.decimals > 0 || n.value >= 10)) {
    const label = (line.slice(0, n.index) + ' ' + line.slice(n.index + n.length)).replace(/\s+/g, ' ').replace(/^[\s,:.-]+|[\s,:]+$/g, '').trim();
    return { ...base, type: 'stat', value: n.value, decimals: n.decimals, ...(n.prefix ? { prefix: n.prefix } : {}), ...(n.suffix ? { suffix: n.suffix } : {}), ...(label ? { label: cap(label, 200) } : {}) };
  }
  return { ...base, type: 'title', title: cap(line, 200) };
}

/** A motion graphic of the given type filled with its example. */
export function defaultMotion(type: MotionType): MotionSpec {
  const m = motionFromText(MOTION_INFO[type].example);
  if (m.type !== type) throw new Error(`the ${type} example reads as ${m.type}`);
  return m;
}

/** The number a stat shows: prefix, the value with its decimals and thousands separators, suffix. */
export function formatStat(value: number, m: Pick<MotionSpec, 'prefix' | 'suffix' | 'decimals'>): string {
  const d = m.decimals ?? 0;
  const v = value.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
  return `${m.prefix ?? ''}${v}${m.suffix ?? ''}`;
}

/** One line describing a motion graphic (timeline labels, agent views, the Director's timeline summary). */
export function motionSummary(m: MotionSpec): string {
  const items = (m.items ?? []).map((i) => (m.type === 'bars' && i.value != null ? `${i.text} ${formatStat(i.value, { prefix: m.prefix, suffix: m.suffix })}` : i.text));
  switch (m.type) {
    case 'stat': return `${formatStat(m.value ?? 0, m)}${m.label ? ` ${m.label}` : ''}`;
    case 'title': return m.title ?? '';
    case 'flow': return `${m.title ? `${m.title}: ` : ''}${items.join(' -> ')}`;
    default: return `${m.title ? `${m.title}: ` : ''}${items.join('; ')}`;
  }
}

/** Items as the inspector shows them: one per line, bars as "label: value". */
export function itemsToText(m: Pick<MotionSpec, 'type' | 'items'>): string {
  return (m.items ?? []).map((i) => (m.type === 'bars' ? `${i.text}: ${i.value ?? 0}` : i.text)).join('\n');
}

/** Items from the inspector's text: one per line (bullets dropped); bars read "label: value" and keep 0 when there is no number. */
export function itemsFromText(text: string, type: MotionType): NonNullable<MotionSpec['items']> {
  const lines = text.split(/\r?\n/).map(clean).filter(Boolean).slice(0, type === 'flow' ? 5 : type === 'bars' || type === 'list' ? 6 : 8);
  return lines.map((l) => {
    if (type !== 'bars') return { text: cap(l, 120) };
    const pair = LABEL_VALUE.exec(l);
    return pair ? { text: cap(clean(pair[1]!), 120), value: Math.max(0, parseNumber(pair[2]!)?.value ?? 0) } : { text: cap(l, 120), value: 0 };
  });
}

/**
 * The same graphic as another type, keeping what carries over: the heading, the items (bars get
 * descending values when they had none), a stat's number from the first bar, a title from the heading.
 */
export function convertMotion(m: MotionSpec, type: MotionType): MotionSpec {
  if (m.type === type) return m;
  const look = { color: m.color, accent: m.accent, panel: m.panel, font: m.font, scale: m.scale };
  const ex = defaultMotion(type);
  const items = (m.items ?? []).filter((i) => i.text.trim());
  const words = m.type === 'stat' ? [formatStat(m.value ?? 0, m), m.label].filter(Boolean).join(' ') : m.title ?? items.map((i) => i.text).join(', ');
  switch (type) {
    case 'title': return { ...look, type, title: cap(words || ex.title!, 200) };
    case 'stat': {
      const v = items.find((i) => i.value != null)?.value ?? m.value ?? ex.value!;
      return { ...look, type, value: v, decimals: m.decimals ?? 0, ...(m.prefix ? { prefix: m.prefix } : {}), ...(m.suffix ? { suffix: m.suffix } : {}), label: cap(m.label ?? m.title ?? items[0]?.text ?? ex.label!, 200) };
    }
    case 'list': case 'flow': {
      const max = type === 'list' ? 6 : 5;
      const kept = items.slice(0, max).map((i) => ({ text: i.text }));
      return { ...look, type, ...(m.title ? { title: m.title } : {}), items: kept.length >= (type === 'flow' ? 2 : 1) ? kept : ex.items! };
    }
    case 'bars': {
      const kept = items.slice(0, 6).map((i, k) => ({ text: i.text, value: i.value ?? Math.max(10, 100 - k * 20) }));
      return { ...look, type, ...(m.title ? { title: m.title } : {}), ...(m.prefix ? { prefix: m.prefix } : {}), ...(m.suffix ? { suffix: m.suffix } : {}), items: kept.length >= 2 ? kept : ex.items! };
    }
  }
}
