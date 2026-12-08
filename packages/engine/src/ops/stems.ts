// Voice and music separation and upscaling: the timeline side, kept pure so it is tested without the Mac's models.
import type { Canvas, Clip, Lane, LaneKind, MediaRef, Op, Project } from '..';
import { anim, clipEnd, defaultAudio, findClip, newLane, uid } from '../model';
import { LANE_LABEL } from '../schema/project';
import { OpError } from './primitives';
import { Tx } from './commands';

/** A lane of `kind` with nothing between from and to, or a new one placed after the last lane of that kind. */
function freeLane(tx: Tx, kind: LaneKind, from: number, to: number, except: Set<string>): string {
  const lanes = tx.doc.lanes.filter((l) => l.kind === kind && !l.locked);
  const free = lanes.find((l) => !l.clips.some((c) => !except.has(c.id) && c.start < to && clipEnd(c) > from));
  if (free) return free.id;
  const all = tx.doc.lanes.filter((l) => l.kind === kind);
  const lane: Lane = newLane(kind, { name: all.length ? `${LANE_LABEL[kind]} ${all.length + 1}` : LANE_LABEL[kind] });
  const last = all.length ? tx.doc.lanes.indexOf(all[all.length - 1]!) : -1;
  tx.do({ op: 'addLane', lane, index: last >= 0 ? last + 1 : tx.doc.lanes.length });
  return lane.id;
}

export interface SeparateResult { ops: Op[]; voiceClip: string; restClip: string; voiceLane: string; restLane: string }

/**
 * Put the two stems of a clip's sound on the timeline in sync with it: the voice on a free Voice lane, everything
 * else on a free Music lane at `restDb`, both linked to the clip, whose own sound is muted (it stays, so unmuting
 * it or undoing brings the original back). Earlier stems of the same clip are replaced.
 */
export function separateAudioOps(doc: Project, clipId: string, stems: { voice: MediaRef; rest: MediaRef }, opts: { restDb?: number } = {}): SeparateResult {
  const loc = findClip(doc, clipId);
  if (!loc) throw new OpError(`clip ${clipId} not found`, 'NOT_FOUND');
  const clip = loc.clip;
  const media = clip.mediaId ? doc.media[clip.mediaId] : undefined;
  if (clip.kind !== 'media' || !media) throw new OpError('voice and music separation needs a video or audio clip', 'INVALID');
  if (!media.hasAudio) throw new OpError('that clip has no sound to separate', 'INVALID');
  const restDb = Math.max(-60, Math.min(6, opts.restDb ?? -12));
  const tx = new Tx(doc);
  for (const m of [stems.voice, stems.rest]) if (!tx.doc.media[m.id]) tx.do({ op: 'addMedia', media: m });
  // Replace earlier stems of this clip.
  const old = new Set<string>();
  for (const l of tx.doc.lanes) for (const c of l.clips) if ((c.meta as { stemOf?: string } | undefined)?.stemOf === clip.id) old.add(c.id);
  for (const id of old) tx.do({ op: 'removeClip', id });
  const link = clip.linkGroup ?? uid('link');
  const audio = clip.audio ?? defaultAudio();
  tx.do({ op: 'updateClip', id: clip.id, patch: { linkGroup: link, audio: { ...audio, muted: true } } });
  const from = clip.start, to = clipEnd(clip);
  const base = (mediaId: string, stem: 'voice' | 'rest', gain: number): Clip => ({
    ...structuredClone(clip), id: uid('clip'), mediaId, linkGroup: link, effects: [], transform: structuredClone(clip.transform),
    name: `${clip.name || media.name} (${stem === 'voice' ? 'voice' : 'music and background'})`,
    audio: { ...audio, muted: false, duckable: false, gainDb: anim(gain) },
    meta: { stemOf: clip.id, stem },
  });
  const voiceLane = freeLane(tx, 'voice', from, to, new Set([clip.id]));
  const voice = base(stems.voice.id, 'voice', audio.gainDb.value ?? 0);
  tx.do({ op: 'addClip', laneId: voiceLane, clip: voice });
  const restLane = freeLane(tx, 'music', from, to, new Set([clip.id]));
  const rest = base(stems.rest.id, 'rest', restDb);
  tx.do({ op: 'addClip', laneId: restLane, clip: rest });
  return { ops: tx.ops, voiceClip: voice.id, restClip: rest.id, voiceLane, restLane };
}

/** What this Mac's upscaler takes (VideoToolbox low-latency super resolution). */
export const UPSCALE_LIMITS = { max: 1280, min: 96 };

export type UpscalePlan = { ok: true; scale: 2 | 1.5; width: number; height: number; magnified: number } | { ok: false; code: 'NOT_VIDEO' | 'TOO_LARGE' | 'TOO_SMALL' | 'SHARP_ENOUGH'; reason: string; magnified?: number };

/**
 * Whether a clip's video gains from upscaling in this frame, and by how much: the factor the frame stretches the
 * source by (cover fills, contain fits, times the clip's own scale) decides 2x or 1.5x; at 1.1x or less it is already
 * sharp enough. Sources larger than the upscaler takes are refused with the reason.
 */
export function planUpscale(media: Pick<MediaRef, 'kind' | 'width' | 'height' | 'hasVideo'>, canvas: Pick<Canvas, 'width' | 'height'>, clip?: Pick<Clip, 'fit' | 'transform'>, limits = UPSCALE_LIMITS): UpscalePlan {
  if (media.kind !== 'video' || !media.width || !media.height) return { ok: false, code: 'NOT_VIDEO', reason: 'Upscaling works on video clips.' };
  const w = media.width, h = media.height;
  const fit = clip?.fit ?? 'cover';
  const fill = fit === 'contain' ? Math.min(canvas.width / w, canvas.height / h) : fit === 'stretch' ? Math.max(canvas.width / w, canvas.height / h) : Math.max(canvas.width / w, canvas.height / h);
  const magnified = Math.round(fill * Math.max(0.05, clip?.transform.scale.value ?? 1) * 100) / 100;
  if (Math.max(w, h) > limits.max) return { ok: false, code: 'TOO_LARGE', magnified, reason: `This Mac upscales video up to ${limits.max} px on its longest side; this clip is ${w}x${h}.` };
  if (Math.min(w, h) < limits.min) return { ok: false, code: 'TOO_SMALL', magnified, reason: `This clip is ${w}x${h}; the upscaler needs at least ${limits.min} px on each side.` };
  if (magnified <= 1.1) return { ok: false, code: 'SHARP_ENOUGH', magnified, reason: `This clip already has enough pixels for the frame (${w}x${h} shown at ${magnified}x).` };
  const scale = magnified >= 1.75 ? 2 : 1.5;
  return { ok: true, scale, width: Math.round(w * scale), height: Math.round(h * scale), magnified };
}
