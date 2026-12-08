import { z } from 'zod';
import { EXPORT_PRESETS } from '@director/engine';
import { findMoments, timelineWords, type Moment } from '@director/analysis';
import { AgentError, defineAct, defineRead, type AgentContext, type ToolDef } from '../core';
import { planShort, type ShortReport } from '../shorts';
import { sec, us } from '../units';
import { docOf } from './read';
import { noTranscript } from './transcript';
import { audienceOf } from './posts';

const CAPTION_STYLES = ['word-pop', 'karaoke', 'boxed', 'clean', 'bold-yellow'] as const;

/** A moment as agents see it: seconds, the reasons behind its score, and the words. */
export function momentView(m: Moment, rank: number) {
  return {
    rank, start: sec(m.start), end: sec(m.end), duration: m.durationSec, title: m.title, hook: m.hook, score: m.score,
    why: m.parts.map((p) => ({ points: p.points, because: p.label })), ...(m.reason ? { reason: m.reason } : {}),
    text: m.text.length > 600 ? `${m.text.slice(0, 600)}...` : m.text,
  };
}

const reportView = (r: ShortReport) => ({
  name: r.name, title: r.title, from: sec(r.sourceStart), to: sec(r.sourceEnd), duration: sec(r.durationUs), removedSeconds: sec(r.removedUs),
  captions: r.captions, zooms: r.zooms, followsFace: r.reframed, centered: r.centered, speakerShotsLeftOut: r.speakerShotsDropped || undefined,
  ...(r.speakerLayouts ? { cutsToWhoIsTalking: { clips: r.speakerLayouts, closeShots: r.closeShots, stackedShots: r.stackedShots } } : {}),
});

function lengthRange(a: { minLength?: number; maxLength?: number }): { minSec: number; maxSec: number } {
  const minSec = a.minLength ?? 30, maxSec = a.maxLength ?? Math.max(60, minSec + 15);
  if (maxSec < minSec + 5) throw new AgentError('INVALID_ARGS', `maxLength (${maxSec} s) must be at least 5 s more than minLength (${minSec} s).`, 'For example minLength 30, maxLength 60.');
  return { minSec, maxSec };
}

export function shortsTools(): ToolDef[] {
  return [
    defineRead({
      name: 'find_moments', title: 'Find moments for shorts', group: 'transcript',
      description: 'Find the strongest stand-alone moments in a long recording to cut into shorts: runs of whole sentences between minLength and maxLength seconds, scored on this Mac for a hook in the first line (question, bold claim, number), a complete ending or takeaway, not starting mid-thought ("and", "but"), clean pauses at the edges, pace and dead air. Best first, never overlapping. Each comes with its score and the reasons behind it; once 5 or more posted shorts have views logged (log_post_results), a "Your audience" part adds what this audience watched. Needs a transcript. Pass the ones you want (or your own ranges from get_transcript) to make_shorts.',
      input: {
        count: z.number().int().min(1).max(20).optional().describe('How many moments, at most (default 5)'),
        minLength: z.number().min(5).max(170).optional().describe('Shortest moment in seconds (default 30)'),
        maxLength: z.number().min(10).max(180).optional().describe('Longest moment in seconds (default 60)'),
      },
      examples: [{ args: {} }, { args: { count: 8, minLength: 15, maxLength: 30 }, note: 'more, shorter moments' }],
      run: async (ctx, a) => {
        const doc = docOf(ctx);
        const words = timelineWords(doc);
        if (!words.length) throw noTranscript();
        const range = lengthRange(a);
        const audience = await audienceOf(ctx);
        const moments = findMoments(words, { count: a.count ?? 5, ...range }, audience);
        return {
          moments: moments.map((m, i) => momentView(m, i + 1)),
          lengthRange: [range.minSec, range.maxSec],
          audience: audience ? `Ranked with what this brand's ${audience.posts} posted shorts showed (the "Your audience" part of each score; get_post_results shows the evidence).` : 'Not yet ranked by audience results (get_post_results says how many more posts are needed).',
          next: moments.length
            ? 'make_shorts {"shorts": [{"start", "end", "title"}, ...]} turns them into short projects; adjust start/end to word times from get_transcript if you want.'
            : `Nothing between ${range.minSec} and ${range.maxSec} s stands on its own here. Try a wider range, or pick ranges yourself from get_transcript.`,
        };
      },
    }),
    defineAct({
      name: 'make_shorts', title: 'Make shorts', group: 'transcript', mutates: true,
      description: 'Turn stretches of the open (long) timeline into separate short projects, one per entry in shorts (start and end in timeline seconds, an optional title). Each short keeps only its stretch, goes vertical 1080x1920, gets pauses and fillers cut, captions, the title on screen for the first 3 seconds (hookTitle false leaves it off), and each wide camera clip follows the speaker\'s face (reframe false centres it instead); with two or more people on camera it cuts to whoever is talking, stacking everyone top and bottom in quick exchanges (speakers false follows one face). The open project does not change; the shorts appear in list_projects, open one with open_project. exportPreset also queues an export of each into the export folder (get_export_status follows them). dryRun returns what each short would be without making anything.',
      input: {
        shorts: z.array(z.object({ start: z.number().min(0).max(36_000), end: z.number().min(0).max(36_000), title: z.string().max(120).optional() }).strict()).min(1).max(20).describe('Stretches of the timeline, seconds; find_moments suggests them'),
        captionStyle: z.enum(CAPTION_STYLES).optional(),
        hookTitle: z.boolean().optional().describe('Show the title over the first 3 seconds (default true)'),
        reframe: z.boolean().optional().describe('Track the speaker\'s face to keep them in the vertical frame (default true; it can take a minute per long video the first time)'),
        speakers: z.boolean().optional().describe('With two or more people on camera, cut to whoever is talking (default true; needs reframe)'),
        exportPreset: z.enum(Object.keys(EXPORT_PRESETS) as [string, ...string[]]).optional().describe('Also export each short with this preset'),
        dryRun: z.boolean().optional().describe('Preview: return what each short would be without making anything'),
      },
      examples: [{ args: { shorts: [{ start: 0.3, end: 6.4, title: 'Stop typing plain prompts' }] } }, { args: { shorts: [{ start: 0.3, end: 4.1 }, { start: 6.9, end: 12.5 }], exportPreset: 'reels-30' }, note: 'two shorts, each exported' }],
      describe: (a) => `Make ${a.shorts.length} short${a.shorts.length === 1 ? '' : 's'}${a.exportPreset ? ' and export them' : ''}: ${a.shorts.map((s) => s.title?.trim() || `${s.start} to ${s.end} s`).join('; ').slice(0, 160)}`,
      run: async (ctx: AgentContext, a) => {
        const doc = docOf(ctx);
        if (!timelineWords(doc).length) throw noTranscript();
        const specs = a.shorts.map((s) => ({ start: us(s.start), end: us(s.end), title: s.title }));
        specs.forEach((s, i) => { if (s.end <= s.start) throw new AgentError('INVALID_RANGE', `shorts[${i}]: end (${sec(s.end)} s) must be after start (${sec(s.start)} s).`, undefined); });
        // Plan every short first (fast, pure) so a bad range fails before anything is written.
        const planned = specs.map((s, i) => planShort(doc, s, { index: i + 1, captionStyle: a.captionStyle, hookTitle: a.hookTitle }));
        if (a.dryRun) return { applied: false, dryRun: true, shorts: planned.map((p) => reportView(p.report)), note: 'Dry run: nothing was made. Faces and speakers are tracked only when the shorts are made, so followsFace is 0 and nothing cuts between speakers here.' };
        const make = ctx.host.makeShorts;
        if (!make) throw new AgentError('UNAVAILABLE', 'This Director build cannot make shorts here.', undefined);
        const made = await make.call(ctx.host, specs, { captionStyle: a.captionStyle, hookTitle: a.hookTitle, reframe: a.reframe, speakers: a.speakers, exportPreset: a.exportPreset });
        return {
          applied: true,
          summary: `Made ${made.length} short${made.length === 1 ? '' : 's'}`,
          shorts: made.map((m) => ({ ...reportView(m.report), project: m.dir, ...(m.exportJobId ? { exportJob: m.exportJobId, exportPath: m.exportPath } : {}) })),
          next: 'open_project {"project": <project>} opens one to fine-tune; the long project stays open until then.',
        };
      },
    }),
  ];
}
