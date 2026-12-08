import { describe, expect, it } from 'vitest';
import { newProject, newClip, defaultAudio, separateAudioOps, applyOps, findClip, validateProject, OpError, type MediaRef, type Project } from '../src';

const S = 1_000_000;
const media = (id: string, kind: MediaRef['kind'], extra: Partial<MediaRef> = {}): MediaRef => ({
  id, path: `/m/${id}`, hash: `hash_${id}`.padEnd(16, '0'), name: `${id}.mp4`, kind, durationUs: 30 * S, hasAudio: true, hasVideo: kind === 'video', addedAt: '2026-12-08T00:00:00.000Z',
  ...(kind === 'video' ? { width: 1920, height: 1080 } : {}), ...extra,
});
function project(lanes?: Project['lanes'][number]['kind'][]): Project {
  const doc = newProject({ name: 'Stems', now: '2026-12-08T00:00:00.000Z', ...(lanes ? { lanes } : {}) });
  doc.media = { cam: media('cam', 'video'), silent: media('silent', 'video', { hasAudio: false }) };
  const lane = doc.lanes.find((l) => l.kind === 'camera')!;
  lane.clips.push(newClip({ id: 'c1', kind: 'media', mediaId: 'cam', start: 2 * S, in: 5 * S, out: 9 * S, audio: { ...defaultAudio(), gainDb: { value: -3 } } }));
  lane.clips.push(newClip({ id: 'c2', kind: 'media', mediaId: 'silent', start: 10 * S, in: 0, out: 2 * S }));
  return doc;
}
const stems = { voice: media('v', 'audio', { role: 'mic' }), rest: media('r', 'audio', { role: 'music' }) };

describe('separateAudioOps', () => {
  it('adds the stem media and two linked clips in sync, the voice at the clip level and the rest at restDb', () => {
    const doc = project();
    const r = separateAudioOps(doc, 'c1', stems, { restDb: -9 });
    const out = applyOps(doc, r.ops).doc;
    expect(validateProject(out)).toEqual([]);
    const c1 = findClip(out, 'c1')!.clip, v = findClip(out, r.voiceClip)!, m = findClip(out, r.restClip)!;
    expect(out.media.v && out.media.r).toBeTruthy();
    expect(c1.audio!.muted).toBe(true);
    expect([v.clip.start, v.clip.in, v.clip.out, m.clip.start, m.clip.in, m.clip.out]).toEqual([2 * S, 5 * S, 9 * S, 2 * S, 5 * S, 9 * S]);
    expect(v.clip.linkGroup).toBe(c1.linkGroup);
    expect([v.clip.audio!.gainDb.value, m.clip.audio!.gainDb.value]).toEqual([-3, -9]);
    expect([v.clip.meta, m.clip.meta]).toEqual([{ stemOf: 'c1', stem: 'voice' }, { stemOf: 'c1', stem: 'rest' }]);
    expect(v.clip.name).toBe('cam.mp4 (voice)');
  });

  it('adds Voice and Music lanes when the project has none, and clamps the level', () => {
    const doc = project(['graphics', 'titles', 'camera']);
    const r = separateAudioOps(doc, 'c1', stems, { restDb: -200 });
    const out = applyOps(doc, r.ops).doc;
    expect(out.lanes.map((l) => l.kind)).toEqual(['graphics', 'titles', 'camera', 'voice', 'music']);
    expect(out.lanes.find((l) => l.kind === 'voice')!.name).toBe('Voice');
    expect(findClip(out, r.restClip)!.clip.audio!.gainDb.value).toBe(-60);
  });

  it('refuses a clip without sound or that is not media', () => {
    const doc = project();
    expect(() => separateAudioOps(doc, 'c2', stems)).toThrow(OpError);
    expect(() => separateAudioOps(doc, 'c2', stems)).toThrow('that clip has no sound to separate');
    expect(() => separateAudioOps(doc, 'nope', stems)).toThrow('clip nope not found');
  });
});
