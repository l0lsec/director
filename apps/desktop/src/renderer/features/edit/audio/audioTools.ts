import { uid, laneOfKind, separateAudioOps, findClip, formatDuration, type Clip, type MediaRef, type Op } from '@director/engine';
import { useProject } from '../../project/store';
import { invoke } from '../../../shell/bridge';
import { useShell } from '../../../shell/store';

/** Replace a clip's audio with a cleaned or enhanced copy (new media; one undo step). */
export async function processClipAudio(clip: Clip, opts: { denoise?: boolean; enhance?: boolean }): Promise<boolean> {
  const doc = useProject.getState().doc;
  if (!doc || !clip.mediaId) return false;
  const src = doc.media[clip.mediaId]!;
  useShell.getState().toast(opts.denoise ? 'Removing background noise' : 'Enhancing voice', 'info');
  const res = await invoke('audio:process', { path: src.path, denoise: opts.denoise, enhance: opts.enhance, projectDir: useProject.getState().dir ?? undefined });
  const [imp] = await invoke('media:import', { paths: [res.path], projectDir: useProject.getState().dir ?? undefined, role: 'mic' });
  if (!imp || !imp.ok) return false;
  const media: MediaRef = { ...imp.media, name: `${src.name} (${opts.denoise ? 'clean' : ''}${opts.denoise && opts.enhance ? ' + ' : ''}${opts.enhance ? 'enhanced' : ''})` };
  const cur = useProject.getState().doc!;
  const ops: Op[] = [];
  if (!cur.media[media.id]) ops.push({ op: 'addMedia', media });
  const voice = laneOfKind(cur, 'voice');
  const onVoice = cur.lanes.find((l) => l.clips.some((c) => c.id === clip.id))?.kind === 'voice';
  if (onVoice || !src.hasVideo) {
    ops.push({ op: 'updateClip', id: clip.id, patch: { mediaId: media.id } });
  } else if (voice) {
    // Video clip: mute its own audio and put the processed voice on the Voice lane, linked.
    const link = clip.linkGroup ?? uid('link');
    ops.push({ op: 'updateClip', id: clip.id, patch: { linkGroup: link, audio: { ...clip.audio!, muted: true } } });
    ops.push({ op: 'addClip', laneId: voice.id, clip: { ...clip, id: uid('clip'), mediaId: media.id, linkGroup: link, effects: [], audio: { ...clip.audio!, muted: false } } });
  }
  return useProject.getState().apply(ops, opts.denoise ? 'Clean up voice' : 'Enhance voice');
}

export interface SeparateReport { voiceClip: string; restClip: string; restDb: number; seconds: number }

/**
 * Split a clip's sound into its voice and everything else (music, room, effects) on this Mac: the voice goes on a
 * Voice lane and the rest on a Music lane at restDb, in sync and linked, and the clip's own sound is muted. One undo step.
 */
export async function separateClipAudio(clipId: string, opts: { restDb?: number } = {}): Promise<SeparateReport> {
  const doc = useProject.getState().doc;
  const loc = doc && findClip(doc, clipId);
  if (!doc || !loc || !loc.clip.mediaId) throw Object.assign(new Error('Pick a video or audio clip to separate.'), { code: 'NOT_FOUND' });
  const src = doc.media[loc.clip.mediaId]!;
  if (!src.hasAudio) throw Object.assign(new Error('That clip has no sound to separate.'), { code: 'NO_AUDIO' });
  const dir = useProject.getState().dir ?? undefined;
  useShell.getState().toast('Separating the voice from the music (on this Mac)', 'info');
  const res = await invoke('audio:separate', { path: src.path, projectDir: dir });
  const [v, r] = await invoke('media:import', { paths: [res.voice.path, res.rest.path], projectDir: dir, role: 'mic' });
  const bad = [v, r].find((x) => !x?.ok);
  if (bad || !v?.ok || !r?.ok) throw Object.assign(new Error(bad && !bad.ok ? bad.error : 'the separated sound could not be added'), { code: 'JOB_FAILED' });
  const voice: MediaRef = { ...v.media, role: 'mic', name: `${src.name} (voice)` };
  const rest: MediaRef = { ...r.media, role: 'music', name: `${src.name} (music and background)` };
  const cur = useProject.getState().doc!;
  const restDb = opts.restDb ?? -12;
  const plan = separateAudioOps(cur, clipId, { voice, rest }, { restDb });
  if (!useProject.getState().apply(plan.ops, 'Separate voice and music')) throw Object.assign(new Error('The timeline changed while separating; nothing was added. Try again.'), { code: 'CONFLICT' });
  const at = formatDuration(loc.clip.start);
  useShell.getState().toast(`Separated the clip at ${at}: its voice is on a Voice lane, the music and background on a Music lane at ${restDb} dB, and the clip's own sound is muted. Set the music level on its clip.`, 'ok', { action: { label: 'Undo', run: () => useProject.getState().undo() } });
  return { voiceClip: plan.voiceClip, restClip: plan.restClip, restDb, seconds: res.voice.probe.durationUs / 1e6 };
}

/** Beat markers for a music clip, mapped from source time to the timeline. */
export async function addBeatMarkers(clip: Clip): Promise<number> {
  const doc = useProject.getState().doc;
  if (!doc || !clip.mediaId) return 0;
  const beats = await invoke('audio:beats', { path: doc.media[clip.mediaId]!.path, projectDir: useProject.getState().dir ?? undefined });
  const rate = clip.speed.kind === 'constant' ? clip.speed.rate : 1;
  const ops: Op[] = beats
    .map((s) => Math.round(s * 1e6))
    .filter((t) => t >= clip.in && t < clip.out)
    .map((t) => ({ op: 'addMarker' as const, marker: { id: uid('beat'), t: Math.round(clip.start + (t - clip.in) / rate), kind: 'beat' as const, label: 'Beat' } }));
  useProject.getState().apply(ops, `Beat markers (${ops.length})`);
  return ops.length;
}
