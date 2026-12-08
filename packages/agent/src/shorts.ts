import {
  applyOps, clipEnd, defaultText, laneOfKind, newClip, reframeKeyframes, rippleDeleteRangesOps, speakerLayoutOps, timelineDuration, uid, validateProject, SPEAKER_LANE,
  type FaceSample, type Op, type Project,
} from '@director/engine';
import { DEFAULT_CAPTIONS, SAFE_ZONES, timelineWords, analyzeSpeakers, planSpeakerShots, frameShots, type MouthSample, type Rect, type SpeakerAnalysis } from '@director/analysis';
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
  /**
   * Lip-movement tracks per media id (the speaker tracker), for footage with two or more people: each AutoCut piece
   * then cuts to whoever is talking, with everyone stacked top and bottom in quick exchanges, instead of following one face.
   */
  speakers?: Record<string, { content?: Rect; samples: MouthSample[] }>;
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
  /** Camera clips laid out by who is talking (two or more people), and the shots made for them. */
  speakerLayouts: number;
  speakerShots: number;
  /** Shots of one person, and of everyone stacked. */
  closeShots: number;
  stackedShots: number;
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

  // 5. Keep the speaker in frame. Footage with two or more people cuts to whoever is talking, piece by piece (shots
  // on Speakers lanes over the clip, everyone stacked in quick exchanges); one person is followed by the face tracker;
  // with neither the picture stays centred.
  let reframed = 0, centered = 0, speakerLayouts = 0, closeShots = 0, stackedShots = 0;
  const canvas = doc.canvas;
  // The words in each camera piece's own source time: the camera's transcript, or what is said on the timeline
  // (a separate mic) mapped onto the piece, so a muted camera with its sound on another lane works too.
  const spoken = timelineWords(doc);
  const cameraPieces = doc.lanes.filter((l) => l.kind === 'camera' && !l.name.startsWith(SPEAKER_LANE)).flatMap((l) => l.clips);
  const wordsIn = (c: Project['lanes'][number]['clips'][number]) => {
    const own = doc.transcript?.find((t) => t.mediaId === c.mediaId)?.words;
    if (own?.length && !c.audio?.muted) return own.filter((w) => w.end > c.in && w.start < c.out);
    const end = clipEnd(c);
    return spoken.filter((w) => w.end > c.start && w.start < end).map((w) => ({ text: w.text, start: c.in + (w.start - c.start), end: c.in + (w.end - c.start) }));
  };
  const analyses = new Map<string, SpeakerAnalysis | null>();
  const analysisOf = (mediaId: string): SpeakerAnalysis | null => {
    if (analyses.has(mediaId)) return analyses.get(mediaId)!;
    const tr = opts.speakers?.[mediaId];
    const words = cameraPieces.filter((c) => c.mediaId === mediaId).flatMap(wordsIn).sort((a, b) => a.start - b.start);
    const a = tr?.samples.length && words.length ? analyzeSpeakers(tr.samples, words, { content: tr.content }) : null;
    const usable = a && a.panels.length >= 2 && a.faces.filter(Boolean).length >= 2 ? a : null;
    analyses.set(mediaId, usable);
    return usable;
  };
  // One shot plan per camera file over the whole moment (AutoCut pieces are sentence-sized, too short to plan alone),
  // sliced into each piece; a sliver under 0.6 s left by a cut joins the shot next to it rather than flashing.
  type Shot = ReturnType<typeof frameShots>[number];
  const plans = new Map<string, Shot[]>();
  const planFor = (mediaId: string, a: SpeakerAnalysis): Shot[] => {
    if (plans.has(mediaId)) return plans.get(mediaId)!;
    const pieces = cameraPieces.filter((c) => c.mediaId === mediaId);
    const from = Math.min(...pieces.map((c) => c.in)), to = Math.max(...pieces.map((c) => c.out));
    const words = pieces.flatMap(wordsIn).sort((x, y) => x.start - y.start);
    const plan = frameShots(planSpeakerShots(a, words, from, to, { minShot: 2.5, maxShot: 7, punchIn: 0.12, splitOnExchange: true, reactionEvery: 0 }), opts.speakers![mediaId]!.samples, a);
    plans.set(mediaId, plan);
    return plan;
  };
  const slice = (plan: Shot[], a: number, b: number): Shot[] => {
    const cut = plan.filter((x) => x.end > a && x.start < b).map((x) => ({ ...x, start: Math.max(a, x.start), end: Math.min(b, x.end) }));
    for (let i = 0; i < cut.length; i++) {
      if (cut.length < 2 || cut[i]!.end - cut[i]!.start >= 600_000) continue;
      const j = i > 0 ? i - 1 : i + 1;
      cut[j] = { ...cut[j]!, start: Math.min(cut[j]!.start, cut[i]!.start), end: Math.max(cut[j]!.end, cut[i]!.end) };
      cut.splice(i, 1); i--;
    }
    return cut;
  };
  const laidOut = new Set<string>();
  for (const lane of doc.lanes.filter((l) => l.kind === 'camera' && !l.name.startsWith(SPEAKER_LANE))) {
    for (const c of [...lane.clips]) {
      const m = c.kind === 'media' && c.mediaId ? doc.media[c.mediaId] : undefined;
      if (!m || m.kind !== 'video' || !m.width || !m.height || c.speed.kind !== 'constant' || c.speed.rate !== 1 || c.reverse) continue;
      const a = analysisOf(m.id);
      if (!a) continue;
      const shots = slice(planFor(m.id, a), c.in, c.out);
      const r = speakerLayoutOps(doc, c.id, { panels: a.panels, faces: a.faces, shots, stack: 'rows' });
      if (!r.clips) continue;
      tx(r.ops);
      laidOut.add(c.id);
      speakerLayouts++;
      closeShots += shots.filter((x) => x.kind === 'solo').length;
      stackedShots += shots.filter((x) => x.kind === 'all').length;
    }
  }
  const speakerShots = doc.lanes.filter((l) => l.name.startsWith(SPEAKER_LANE)).reduce((n, l) => n + l.clips.length, 0);
  const reframeOps: Op[] = [];
  for (const lane of doc.lanes.filter((l) => (l.kind === 'camera' || l.kind === 'screen') && !l.name.startsWith(SPEAKER_LANE))) {
    for (const c of lane.clips) {
      if (laidOut.has(c.id)) continue;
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
      captions: reel?.report.captions ?? 0, zooms: reel?.report.zooms ?? 0, reframed, centered, speakerShotsDropped: speakerClips.length,
      speakerLayouts, speakerShots, closeShots, stackedShots, words: timelineWords(doc).length,
    },
  };
}
