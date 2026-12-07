import {
  applyOps, clipEnd, defaultText, laneOfKind, newClip, reframeKeyframes, rippleDeleteRangesOps, timelineDuration, uid, validateProject, SPEAKER_LANE,
  type FaceSample, type Op, type Project,
} from '@director/engine';
import { DEFAULT_CAPTIONS, SAFE_ZONES, timelineWords } from '@director/analysis';
import { AgentError } from './core';
import { planMakeReel } from './makereel';

/** A stretch of the long timeline to turn into a short (timeline microseconds). */
export interface ShortSpec { start: number; end: number; title?: string }

export interface ShortOptions {
  captionStyle?: string;
  /** Put the title on screen for the first seconds (default true). */
  hookTitle?: boolean;
  /** Face tracks per media id (from the face tracker), to keep the speaker centred in the vertical frame. */
  faces?: Record<string, FaceSample[]>;
  /** 1-based number of this short among those made from the same recording. */
  index?: number;
  name?: string;
  id?: string;
  now?: string;
}

export interface ShortReport {
  name: string;
  title: string;
  sourceStart: number;
  sourceEnd: number;
  durationUs: number;
  removedUs: number;
  autoCuts: number;
  captions: number;
  zooms: number;
  /** Camera clips that follow a tracked face, and those centred because no face was found. */
  reframed: number;
  centered: number;
  /** Speaker-layout shots left out (they were framed for the wide picture). */
  speakerShotsDropped: number;
  words: number;
}

const HOOK_TITLE_US = 3_000_000;
const MIN_SHORT_US = 1_000_000;

const mmss = (us: number) => { const t = Math.round(us / 1e6); return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`; };

/** A project name for the n-th short of a recording. */
export function shortName(sourceName: string, index: number, title: string): string {
  return `${sourceName} short ${index}: ${title}`.replace(/\s+/g, ' ').trim().slice(0, 200);
}

/**
 * Build a short as a new project from a stretch of a long one: only that stretch (every lane, cut with ripple),
 * then the Make Reel pass on it (vertical 1080x1920, pauses and fillers cut, cues, captions), each wide camera
 * clip reframed on the speaker's face, the title on screen for the first seconds, and a note saying where it
 * came from. Pure: the source project is not changed.
 */
export function planShort(source: Project, spec: ShortSpec, opts: ShortOptions = {}): { doc: Project; report: ShortReport } {
  const D = timelineDuration(source);
  if (!Number.isFinite(spec.start) || !Number.isFinite(spec.end) || spec.start < 0 || spec.end > D + 1_000 || spec.end - spec.start < MIN_SHORT_US) {
    throw new AgentError('INVALID_RANGE', `A short needs at least 1 s inside the timeline (0 to ${(D / 1e6).toFixed(2)} s); got ${(spec.start / 1e6).toFixed(2)} to ${(spec.end / 1e6).toFixed(2)} s.`, 'find_moments suggests ranges; get_transcript gives word times.');
  }
  const start = Math.max(0, Math.round(spec.start)), end = Math.min(D, Math.round(spec.end));
  let doc = source;
  const tx = (ops: Op[]) => { if (ops.length) doc = applyOps(doc, ops).doc; };

  // 1. Everything editable, no long-form script, no speaker-layout shots framed for the wide picture.
  const speakerClips = source.lanes.flatMap((l) => l.clips.filter((c) => (c.meta as { speakerLayout?: string } | undefined)?.speakerLayout));
  tx([
    ...source.lanes.filter((l) => l.locked).map((l) => ({ op: 'updateLane' as const, id: l.id, patch: { locked: false } })),
    ...speakerClips.map((c) => ({ op: 'removeClip' as const, id: c.id })),
    ...(source.scriptText != null || source.scriptRef ? [{ op: 'setMeta' as const, patch: {}, unset: ['scriptText', 'scriptRef'] }] : []),
  ]);
  tx(doc.lanes.filter((l) => l.name.startsWith(SPEAKER_LANE) && !l.clips.length).map((l) => ({ op: 'removeLane' as const, id: l.id })));

  // 2. Only the moment: ripple out what comes after it, then what comes before.
  tx(rippleDeleteRangesOps(doc, [{ from: end, to: timelineDuration(doc) }, { from: 0, to: start }]));

  // 3. Media and transcripts the short no longer uses are dropped.
  const used = new Set(doc.lanes.flatMap((l) => l.clips.map((c) => c.mediaId).filter((m): m is string => !!m)));
  tx([
    ...Object.keys(doc.media).filter((id) => !used.has(id)).map((id) => ({ op: 'removeMedia' as const, id })),
    ...(doc.transcript ? [{ op: 'setMeta' as const, patch: { transcript: doc.transcript.filter((t) => used.has(t.mediaId)) } }] : []),
  ]);

  // 4. The Make Reel pass: vertical, AutoCut, cues, captions.
  const style = opts.captionStyle ?? source.settings.captionStyleId ?? DEFAULT_CAPTIONS.styleId;
  if (doc.settings.safeZone === 'none') tx([{ op: 'setMeta', patch: { settings: { ...doc.settings, safeZone: 'reels' } } }]);
  const reel = timelineWords(doc).length ? planMakeReel(doc, style) : null;
  if (reel) tx(reel.ops);
  else if (doc.canvas.width !== 1080 || doc.canvas.height !== 1920) tx([{ op: 'setCanvas', patch: { width: 1080, height: 1920 } }]);

  // 5. Keep the speaker in frame: wide camera clips with their default framing follow the face, or stay centred.
  let reframed = 0, centered = 0;
  const canvas = doc.canvas;
  const reframeOps: Op[] = [];
  for (const lane of doc.lanes.filter((l) => l.kind === 'camera' || l.kind === 'screen')) {
    for (const c of lane.clips) {
      const m = c.kind === 'media' && c.mediaId ? doc.media[c.mediaId] : undefined;
      if (!m || m.kind !== 'video' || !m.width || !m.height) continue;
      const t = c.transform;
      const plain = !t.x.keyframes?.length && t.x.value === 0 && t.y.value === 0 && t.scale.value === 1 && !t.scale.keyframes?.length && (c.fit ?? 'cover') === 'cover';
      if (!plain || m.width / m.height <= canvas.width / canvas.height + 0.01) continue;
      if (lane.kind === 'screen') { reframeOps.push({ op: 'updateClip', id: c.id, patch: { fit: 'contain' } }); continue; }
      const track = opts.faces?.[m.id];
      if (track?.some((s) => s.faces.length)) {
        reframeOps.push({ op: 'updateClip', id: c.id, patch: { fit: 'cover', transform: { ...t, x: reframeKeyframes(track, c, { width: m.width, height: m.height }, canvas) } } });
        reframed++;
      } else { centered++; }
    }
  }
  tx(reframeOps);

  // 6. The title over the opening seconds, inside the top of the safe zone.
  const title = (spec.title ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
  const titles = laneOfKind(doc, 'titles');
  const len = timelineDuration(doc);
  if (title && opts.hookTitle !== false && titles && len > 0) {
    const dur = Math.min(HOOK_TITLE_US, len);
    if (!titles.clips.some((c) => c.start < dur && clipEnd(c) > 0)) {
      const zone = SAFE_ZONES[doc.settings.safeZone] ?? { top: 0.1 };
      const clip = newClip({ id: uid('title'), kind: 'text', start: 0, out: dur, name: 'Short title', text: defaultText(title, { size: 78, weight: 900, maxWidth: 0.8, lineHeight: 1.05, box: { color: 'rgba(0,0,0,0.7)', padding: 22, radius: 16 }, animationIn: 'pop', animationDuration: 160_000 }), meta: { shortTitle: true } });
      clip.transform = { ...clip.transform, y: { value: Math.round(-canvas.height / 2 + canvas.height * (zone.top + 0.09)) } };
      tx([{ op: 'addClip', laneId: titles.id, clip }]);
    }
  }

  // 7. Lanes locked in the long project stay locked in the short.
  tx(doc.lanes.filter((l) => source.lanes.some((x) => x.id === l.id && x.locked)).map((l) => ({ op: 'updateLane' as const, id: l.id, patch: { locked: true } })));

  // 8. Where it came from, as a note at the start (the marker keeps the exact source range).
  tx([{ op: 'addMarker', marker: { id: uid('mk'), t: 0, kind: 'note', label: `From "${source.name.slice(0, 120)}", ${mmss(start)} to ${mmss(end)}`, data: { shortOf: source.id, sourceStart: start, sourceEnd: end } } }]);

  const now = opts.now ?? new Date().toISOString();
  const index = opts.index ?? 1;
  const name = (opts.name ?? shortName(source.name, index, title || `${mmss(start)} to ${mmss(end)}`)).slice(0, 200);
  doc = { ...doc, id: opts.id ?? uid('proj'), name, createdAt: now, updatedAt: now };
  const problems = validateProject(doc);
  if (problems.length) throw new AgentError('INVALID_SHORT', `The short could not be built: ${problems.slice(0, 3).join('; ')}`, undefined);
  return {
    doc,
    report: {
      name, title, sourceStart: start, sourceEnd: end, durationUs: timelineDuration(doc), removedUs: reel?.report.removedUs ?? 0, autoCuts: reel?.report.autoCuts ?? 0,
      captions: reel?.report.captions ?? 0, zooms: reel?.report.zooms ?? 0, reframed, centered, speakerShotsDropped: speakerClips.length, words: timelineWords(doc).length,
    },
  };
}
