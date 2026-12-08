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

/**
 * What this Mac's upscalers take. The low-latency scaler (1.5x, 2x, sometimes 4x; nothing to download) takes sources
 * from 96 to 1280 px a side and makes at most 1920 px a side, in whole pixels, so which factors a size gets depends
 * on the size: 640x360 gets 1.5x and 2x, 1280x720 only 1.5x. The 4x model scaler takes sources up to 1920x1080
 * (wider than tall, or square) once its model has been downloaded from Apple.
 */
export const UPSCALE_LIMITS = { max: 1280, min: 96, maxOut: 1920, large: { maxWidth: 1920, maxHeight: 1080 } };

export type UpscaleModel = 'ready' | 'download' | 'downloading' | 'unsupported';

/** What the native check says about one source size: the low-latency factors, and the 4x model scaler. */
export interface UpscaleOptions {
  scales?: number[];
  large?: { fits: boolean; model: UpscaleModel } | null;
}

/** The low-latency factors for a source size, by the rule above (the native check is the authority when it answers). */
export function lowLatencyScales(width: number, height: number, limits = UPSCALE_LIMITS): number[] {
  if (Math.max(width, height) > limits.max || Math.min(width, height) < limits.min) return [];
  return [1.5, 2, 4].filter((s) => Number.isInteger(width * s) && Number.isInteger(height * s) && width * s <= limits.maxOut && height * s <= limits.maxOut);
}

export type UpscalePlan =
  | { ok: true; scale: number; width: number; height: number; magnified: number; engine: 'fast' | 'model'; needsModel: boolean; scales: number[] }
  | { ok: false; code: 'NOT_VIDEO' | 'TOO_LARGE' | 'TOO_SMALL' | 'SHARP_ENOUGH' | 'UNSUPPORTED_SCALE'; reason: string; magnified?: number; scales?: number[] };

const x = (s: number) => `${s}x`;
const list = (xs: number[]) => (xs.length <= 1 ? xs.map(x).join('') : `${xs.slice(0, -1).map(x).join(', ')} or ${x(xs[xs.length - 1]!)}`);

/**
 * Whether a clip's video gains from upscaling in this frame, and by how much. The frame stretches the source by
 * `magnified` (cover fills, contain fits, times the clip's own scale); the plan takes the smallest factor that leaves
 * at most a 1.17x stretch (2x from 1.75x, 4x above 2.33x), else the largest there is, and never more than twice what
 * the frame needs. 4x is always the model scaler
 * (much sharper than the low-latency 4x), and `needsModel` says its one-time download has not happened. At 1.1x or
 * less a clip is sharp enough; `want` asks for one factor anyway. Sizes no scaler takes are refused with the reason.
 */
export function planUpscale(media: Pick<MediaRef, 'kind' | 'width' | 'height' | 'hasVideo'>, canvas: Pick<Canvas, 'width' | 'height'>, clip?: Pick<Clip, 'fit' | 'transform'>, opts: UpscaleOptions = {}, want?: number): UpscalePlan {
  if (media.kind !== 'video' || !media.width || !media.height) return { ok: false, code: 'NOT_VIDEO', reason: 'Upscaling works on video clips.' };
  const w = media.width, h = media.height;
  const fit = clip?.fit ?? 'cover';
  const fill = fit === 'contain' ? Math.min(canvas.width / w, canvas.height / h) : Math.max(canvas.width / w, canvas.height / h);
  const magnified = Math.round(fill * Math.max(0.05, clip?.transform.scale.value ?? 1) * 100) / 100;
  const large = opts.large ?? null;
  const largeOk = !!large && large.fits && large.model !== 'unsupported';
  const scales = [...new Set([...(opts.scales ?? lowLatencyScales(w, h)).filter((s) => s !== 4), ...(largeOk ? [4] : [])])].sort((a, b) => a - b);
  if (!scales.length) {
    const tooSmall = Math.min(w, h) < UPSCALE_LIMITS.min && !largeOk;
    if (tooSmall) return { ok: false, code: 'TOO_SMALL', magnified, reason: `This clip is ${w}x${h}; the upscaler needs at least ${UPSCALE_LIMITS.min} px on each side.` };
    const at4 = large && large.model !== 'unsupported' ? `, or up to ${UPSCALE_LIMITS.large.maxWidth}x${UPSCALE_LIMITS.large.maxHeight} (wider than tall) at 4x` : '';
    return { ok: false, code: 'TOO_LARGE', magnified, reason: `This Mac upscales video up to ${UPSCALE_LIMITS.max} px on its longest side${at4}; this clip is ${w}x${h}.` };
  }
  let scale: number;
  if (want !== undefined) {
    if (!scales.includes(want)) return { ok: false, code: 'UNSUPPORTED_SCALE', magnified, scales, reason: `A ${w}x${h} clip can be upscaled ${list(scales)} on this Mac, not ${x(want)}.` };
    scale = want;
  } else {
    if (magnified <= 1.1) return { ok: false, code: 'SHARP_ENOUGH', magnified, scales, reason: `This clip already has enough pixels for the frame (${w}x${h} shown at ${magnified}x).` };
    // Never more than twice what the frame needs (so 4x from 2x), or a 1080p clip shown at 1.8x would become 8K.
    const sensible = scales.filter((s) => s <= Math.max(2, magnified * 2));
    if (!sensible.length) return { ok: false, code: 'TOO_LARGE', magnified, scales, reason: `This Mac upscales video up to ${UPSCALE_LIMITS.max} px on its longest side; at ${w}x${h} only 4x fits, which is more than this frame needs (it shows the clip at ${magnified}x).` };
    scale = sensible.find((s) => magnified / s <= 1.75 / 1.5 + 1e-9) ?? sensible[sensible.length - 1]!;
  }
  const engine = scale === 4 ? 'model' : 'fast';
  return { ok: true, scale, width: Math.round(w * scale), height: Math.round(h * scale), magnified, engine, needsModel: engine === 'model' && large?.model !== 'ready', scales };
}
