import { z } from 'zod';
import {
  MOTION_INFO, MOTION_LOOK, MOTION_TYPES, MOTION_DURATION, insertClipOps, motionFromText, motionProblems, motionSummary, motionIdeas, newClip,
  type MotionSpec, type Op,
} from '@director/engine';
import { timelineWords } from '@director/analysis';
import { AgentError, defineEdit, defineRead } from '../core';
import { docOf } from './read';
import { noTranscript } from './transcript';
import { Color, LaneRef, Ref, Seconds, clipRef, frameUs, laneRef, sec, us } from '../units';

const Item = z.object({ text: z.string().min(1).max(120), value: z.number().min(0).max(1e12).optional() }).strict();

/** Fields every motion tool takes; each overrides what text or the current graphic says. */
const Fields = {
  type: z.enum(MOTION_TYPES).optional().describe(`What to draw: ${MOTION_TYPES.map((t) => `${t} (${MOTION_INFO[t].description.toLowerCase()})`).join('; ')}`),
  title: z.string().max(200).optional().describe('The heading (list, bars, flow) or the words of a title'),
  value: z.number().min(-1e12).max(1e12).optional().describe('stat: the number it counts up to'),
  prefix: z.string().max(12).optional().describe('Before the number, e.g. "$"'),
  suffix: z.string().max(12).optional().describe('After the number, e.g. "%", "K", "x"'),
  decimals: z.number().int().min(0).max(3).optional().describe('Digits after the decimal point'),
  label: z.string().max(200).optional().describe('stat: the line under the number'),
  items: z.array(Item).max(8).optional().describe('list points, bars (each with a value) or flow steps, in order'),
  color: Color.optional().describe('Text color'),
  accent: Color.optional().describe('Highlight color: the number, bars, dots, arrows'),
  panel: z.enum(['card', 'solid', 'none']).optional().describe('card: a dark rounded card behind it (default); solid: an opaque full-frame background; none: graphics only'),
  font: z.string().min(1).max(120).optional().describe('Font family, e.g. Inter'),
  scale: z.number().min(0.4).max(2.5).optional().describe('Size, 1 is the default'),
};
type FieldArgs = { [K in keyof typeof Fields]?: z.output<(typeof Fields)[K]> };

function applyFields(base: MotionSpec, a: FieldArgs): MotionSpec {
  const m: MotionSpec = { ...base };
  for (const k of ['type', 'title', 'value', 'prefix', 'suffix', 'decimals', 'label', 'items', 'color', 'accent', 'panel', 'font', 'scale'] as const) if (a[k] !== undefined) (m as Record<string, unknown>)[k] = a[k];
  return m;
}

function check(m: MotionSpec): void {
  const p = motionProblems(m);
  if (p.length) throw new AgentError('INVALID_MOTION', `That ${MOTION_INFO[m.type].noun} cannot be drawn: ${p.join('; ')}.`, `A ${MOTION_INFO[m.type].noun}: ${MOTION_INFO[m.type].description.toLowerCase()}. Example text: ${JSON.stringify(MOTION_INFO[m.type].example)}.`);
}

/** add_motion arguments that draw this spec at t seconds. */
function addArgs(m: MotionSpec, start: number) {
  const pick = <K extends keyof MotionSpec>(k: K) => (m[k] != null ? { [k]: m[k] } : {});
  return { start, type: m.type, ...pick('title'), ...pick('value'), ...pick('prefix'), ...pick('suffix'), ...(m.type === 'stat' ? pick('decimals') : {}), ...pick('label'), ...pick('items') };
}

export const motionTools = [
  defineRead({
    name: 'suggest_motion', title: 'Motion graphic ideas from what was said', group: 'text',
    description: 'Read the transcript for moments a motion graphic would help, in time order: a number worth counting up (a stat), "first, second, third" (a list), "then ... then" (a flow of steps), two or more labelled numbers (a bar chart). Each idea has when it is said, the words it came from, why, and addMotion: the exact add_motion arguments to place it there. Offer the best one or two; add them only when the person agrees. Needs a transcript.',
    input: {
      from: Seconds.optional().describe('Only ideas said from this time (seconds)'),
      to: Seconds.optional().describe('Only ideas said before this time (seconds)'),
      max: z.number().int().min(1).max(30).optional().describe('At most this many ideas (default 12)'),
    },
    examples: [{ args: {} }, { args: { from: 10, to: 40, max: 3 } }],
    run: (ctx, a) => {
      const doc = docOf(ctx);
      const words = timelineWords(doc).filter((w) => (a.from == null || w.start >= us(a.from)) && (a.to == null || w.end <= us(a.to)));
      if (!timelineWords(doc).length) throw noTranscript();
      const ideas = motionIdeas(words, a.max ?? 12);
      return {
        ideas: ideas.map((i) => ({ type: i.type, start: sec(i.start), end: sec(i.end), said: i.said, why: i.why, shows: motionSummary(i.spec), addMotion: addArgs(i.spec, sec(i.start)) })),
        next: ideas.length ? 'add_motion with an idea\'s addMotion arguments places it where it is said (on the Graphics lane, 4 s by default).' : 'Nothing here reads as a number, a list, steps or a comparison. add_motion with text makes one from your own words.',
      };
    },
  }),
  defineEdit({
    name: 'add_motion', title: 'Add a motion graphic', group: 'text',
    description: `Add an animated graphic at \`start\` seconds for \`duration\` seconds (default ${MOTION_DURATION / 1e6}) on the graphics lane (or \`lane\`): a stat (a number counting up with a line under it), a list (points appearing one by one), a title (words popping in, then a highlight), bars (a bar chart growing to its values) or a flow (steps in boxes joined by arrows). Easiest: pass \`text\` and Director picks the type and fills it in: one line with a number ("73% of people never save") makes a stat, "label: number" lines make bars, arrows ("Idea -> Script -> Edit") make a flow, several lines make a list (a first plain line is the heading), anything else a title. Or set type and the fields yourself; fields override what text gives. y moves it in project pixels from the frame center (+y is down). It fades and settles in, animates its parts in order, and fades out in the last 0.35 seconds.`,
    input: {
      text: z.string().min(1).max(2000).optional().describe('Plain text to turn into a graphic (see the description)'),
      start: Seconds, duration: z.number().min(0.5).max(600).optional().describe('Seconds (default 4)'),
      lane: LaneRef.optional(), y: z.number().optional(), name: z.string().max(200).optional(),
      ...Fields,
    },
    examples: [
      { args: { text: '73% of people never save', start: 2, duration: 4 }, note: 'A stat from plain text' },
      { args: { type: 'bars', title: 'Where the money went', items: [{ text: 'Rent', value: 1400 }, { text: 'Food', value: 620 }, { text: 'Apps', value: 310 }], prefix: '$', start: 8 } },
      { args: { text: 'Idea -> Script -> Record -> Edit', start: 12, panel: 'none' } },
    ],
    plan: (doc, a) => {
      if (!a.text && !a.type) throw new AgentError('INVALID_ARGS', 'Give text to turn into a graphic, or a type with its fields.', 'For example {"text": "73% of people never save", "start": 2}.');
      const fromText = a.text ? motionFromText(a.text) : { ...MOTION_LOOK, type: a.type! };
      // A type given with text keeps what text found where it fits (a list's items, a stat's number).
      const m = applyFields(a.type && a.text && a.type !== fromText.type ? { ...fromText, type: a.type, ...(a.type === 'title' && !fromText.title ? { title: a.text.split('\n')[0]!.slice(0, 200) } : {}) } : fromText, a);
      check(m);
      const lane = laneRef(doc, a.lane ?? 'graphics', { unlocked: true });
      const start = frameUs(doc, a.start);
      const clip = newClip({ kind: 'motion', start, in: 0, out: us(a.duration ?? MOTION_DURATION / 1e6), name: a.name ?? `${MOTION_INFO[m.type].label}: ${motionSummary(m)}`.slice(0, 120), motion: m });
      if (a.y != null) clip.transform = { ...clip.transform, y: { value: a.y } };
      return { ops: insertClipOps(doc, lane.id, clip, false), summary: `Add a ${MOTION_INFO[m.type].noun} at ${sec(start)} s: ${motionSummary(m).slice(0, 60)}`, result: { clip: clip.id, lane: lane.id, type: m.type, motion: m } };
    },
  }),

  defineEdit({
    name: 'update_motion', title: 'Edit a motion graphic', group: 'text', idempotent: true,
    description: 'Change a motion graphic: its type, title, number (value, prefix, suffix, decimals, label), items, colors, panel, font or size. Pass `text` to rebuild it from plain text, as add_motion does. Times and position are changed with trim_clip, move_clip and set_clip.',
    input: { clip: Ref, text: z.string().min(1).max(2000).optional(), ...Fields },
    examples: [{ args: { clip: 'clip_motion', value: 81, label: 'of people never save' } }, { args: { clip: 'clip_motion', accent: '#5fd1ff', panel: 'none' } }],
    plan: (doc, a) => {
      const { clip } = clipRef(doc, a.clip, { unlocked: true });
      if (clip.kind !== 'motion' || !clip.motion) throw new AgentError('NOT_MOTION', `Clip ${a.clip} is a ${clip.kind} clip, not a motion graphic.`, 'get_timeline lists clips with kind "motion"; add one with add_motion.');
      const base = a.text ? { ...motionFromText(a.text), color: clip.motion.color, accent: clip.motion.accent, panel: clip.motion.panel, font: clip.motion.font, scale: clip.motion.scale } : clip.motion;
      const m = applyFields(base, a);
      check(m);
      const ops: Op[] = [{ op: 'updateClip', id: clip.id, patch: { motion: m, name: `${MOTION_INFO[m.type].label}: ${motionSummary(m)}`.slice(0, 120) } }];
      return { ops, summary: `Edit the ${MOTION_INFO[m.type].noun}: ${motionSummary(m).slice(0, 60)}`, result: { clip: clip.id, motion: m } };
    },
  }),
];
