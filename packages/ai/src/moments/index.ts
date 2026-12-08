import { z } from 'zod';
import { sentences, snapMoment, titleFrom, describeEffect, type AudienceModel, type Moment, type MomentOptions, type MomentWord } from '@director/analysis';
import type { ClaudeClient, CallRecord } from '../client/claude';

/** What Claude returns. No numeric bounds (structured outputs); `normalizeMoments` enforces them. */
export const MomentsSchema = z.object({
  moments: z.array(z.object({
    start: z.number().describe('Seconds from the start of the recording where the first sentence of the moment begins'),
    end: z.number().describe('Seconds from the start of the recording where the last sentence of the moment ends'),
    title: z.string().describe('A short on-screen title for the short, at most 8 words, no emoji'),
    reason: z.string().describe('One sentence: why this moment stands on its own and holds attention'),
  })).describe('Best first'),
});
export type MomentsOutput = z.infer<typeof MomentsSchema>;

export const MOMENTS_SYSTEM = `You are a short-form video editor cutting a long recording (a podcast, talk, lesson or YouTube video) into vertical shorts for Reels, TikTok and YouTube Shorts.
You receive the transcript as timed sentences, never the video.
Pick the strongest moments, best first. A good moment:
- stands on its own: a viewer who has not seen the rest understands it, so it does not start with "and", "but", "so" or a reference back to something earlier;
- opens with a hook in its first sentence (a question, a bold claim, a number, a surprising statement);
- builds to a payoff: an answer, a lesson, a punchline or a clear takeaway, and ends on a complete sentence;
- has little dead air or rambling.
Moments must not overlap. Start each at the beginning of a sentence and end it at the end of a sentence, using the times given. Times are seconds.
Titles are what the short is about in a few plain words, not clickbait.`;

const f = (s: number) => s.toFixed(2);

/** What this creator's posted shorts showed, for the prompt: what did better and worse than their typical short. */
export function audienceLines(a: AudienceModel | null | undefined): string[] {
  if (!a?.ready || !a.effects.length) return [];
  const up = a.effects.filter((e) => e.points > 0).slice(0, 5), down = a.effects.filter((e) => e.points < 0).slice(0, 5);
  return [
    `What this creator's audience watched, from ${a.posts} posted shorts (typical ${a.typicalViews ?? 0} views). Prefer moments like the first list, avoid the second, but never at the cost of a moment that stands on its own:`,
    ...(up.length ? ['Did better:', ...up.map((e) => `- ${describeEffect(e)}`)] : []),
    ...(down.length ? ['Did worse:', ...down.map((e) => `- ${describeEffect(e)}`)] : []),
  ];
}

export function momentsPrompt(words: MomentWord[], o: MomentOptions, goal?: string, audience?: AudienceModel | null): string {
  const ss = sentences(words);
  const dur = words.length ? words[words.length - 1]!.end / 1e6 : 0;
  return [
    `Recording length: ${f(dur)} s. ${ss.length} sentences.`,
    'Transcript (seconds):',
    ss.map((x) => `[${f(x.start / 1e6)}-${f(x.end / 1e6)}] ${x.text}`).join('\n') || '(no speech)',
    '',
    `Pick up to ${o.count} moments, each between ${o.minSec} and ${o.maxSec} seconds long${o.targetSec ? ` (about ${o.targetSec} s is ideal)` : ''}.`,
    goal?.trim() ? `The creator's goal: ${goal.trim()}` : '',
    ...audienceLines(audience),
  ].filter((l) => l !== '').join('\n');
}

/** Dashes Claude may write become a colon or comma (the product never shows an em or en dash). */
export function plainDashes(text: string): string {
  return text.replace(/\s*[\u2014\u2013]\s*(?=\S)/g, ': ').replace(/\s*[\u2014\u2013]\s*$/, '').trim();
}

export interface DroppedMoment { index: number; reason: string }

/**
 * Turn Claude's picks into moments on sentence boundaries, in Claude's order. Each pick is widened to
 * the sentences it touches, trimmed to whole sentences when it runs long, and dropped (with a reason)
 * when it has no speech, is too short, or overlaps a better pick. Scores come from the local scoring,
 * so every number still opens what it is made of.
 */
export function normalizeMoments(words: MomentWord[], raw: MomentsOutput['moments'], o: MomentOptions, audience?: AudienceModel | null): { moments: Moment[]; dropped: DroppedMoment[] } {
  const moments: Moment[] = [];
  const dropped: DroppedMoment[] = [];
  const ss = sentences(words);
  const tooLong = o.maxSec * 1.15, tooShort = o.minSec * 0.85;
  raw.forEach((r, index) => {
    const drop = (reason: string) => dropped.push({ index, reason });
    if (moments.length >= o.count) return drop(`more than the ${o.count} asked for`);
    if (!Number.isFinite(r.start) || !Number.isFinite(r.end)) return drop('its times are not numbers');
    let m = snapMoment(words, Math.round(r.start * 1e6), Math.round(r.end * 1e6), o, { toSentences: true, source: 'claude', audience });
    if (!m) return drop(`no speech between ${f(r.start)} and ${f(r.end)} s`);
    if (m.durationSec > tooLong) {
      // Keep whole sentences up to the longest allowed length.
      const lastFit = [...ss].reverse().find((x) => x.first >= m!.firstWord && x.last <= m!.lastWord && x.end - m!.start <= o.maxSec * 1e6);
      m = lastFit ? snapMoment(words, m.start, lastFit.end, o, { source: 'claude', audience }) : null;
      if (!m) return drop(`longer than ${o.maxSec} s with no sentence break to trim at`);
    }
    if (m.durationSec < tooShort) return drop(`only ${m.durationSec.toFixed(1)} s, shorter than the ${o.minSec} s minimum`);
    const clash = moments.findIndex((p) => m!.start < p.end && p.start < m!.end);
    if (clash >= 0) return drop(`overlaps moment ${clash + 1}`);
    const title = plainDashes(r.title).replace(/\s+/g, ' ').slice(0, 80).trim();
    moments.push({ ...m, title: title || titleFrom(m.hook), reason: plainDashes(r.reason).slice(0, 300) || undefined });
  });
  return { moments, dropped };
}

export interface PickedMoments { moments: Moment[]; dropped: DroppedMoment[]; record: CallRecord }

/** Ask Claude for the best moments in a timed transcript (text only), then normalize them. */
export async function pickMoments(client: ClaudeClient, input: { words: MomentWord[]; options: MomentOptions; goal?: string; audience?: AudienceModel | null }): Promise<PickedMoments> {
  const { data, record } = await client.call({
    task: 'moments',
    system: MOMENTS_SYSTEM,
    prompt: momentsPrompt(input.words, input.options, input.goal, input.audience),
    schema: MomentsSchema,
    effort: 'medium',
    maxTokens: 8000,
  });
  return { ...normalizeMoments(input.words, data.moments, input.options, input.audience), record };
}
