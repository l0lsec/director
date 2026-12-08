import { describe, expect, it } from 'vitest';
import { applyOps, clipEnd, defaultAudio, newClip, newLane, newProject, timelineDuration, validateProject, SPEAKER_LANE, type FaceSample, type MediaRef, type Op, type Project } from '@director/engine';
import { timelineWords, BASE_SCORE } from '@director/analysis';
import { callTool, planShort, shortName } from '../src';
import { makeCtx, type TestCtx } from './fixture';

const S = 1_000_000;
const media = (id: string, kind: MediaRef['kind'], dur: number, extra: Partial<MediaRef> = {}): MediaRef => ({
  id, path: `/fixtures/${id}`, hash: `h_${id}`, name: id, kind, durationUs: dur * S, hasAudio: kind === 'audio', hasVideo: kind !== 'audio', addedAt: '', ...extra,
});

/** Sentences spoken across 0 to 120 s: about 2.4 words a second, 0.6 s between sentences, an "um" at 41 s. */
function transcript(): Array<{ text: string; start: number; end: number }> {
  const sentence = 'Here is one more sentence about saving money every single week.'.split(' ');
  const out: Array<{ text: string; start: number; end: number }> = [];
  let t = 0.5 * S;
  while (t < 118 * S) {
    for (const w of sentence) { out.push({ text: w, start: t, end: t + 300_000 }); t += 400_000; }
    t += 600_000;
    if (t > 40.5 * S && !out.some((w) => w.text === 'um')) { out.push({ text: 'um', start: t, end: t + 250_000 }); t += 900_000; }
  }
  return out.filter((w) => w.end <= 119.5 * S);
}

/** A two-minute landscape talk: muted camera, voice with a transcript, screen, b-roll, music on a locked lane, speaker-layout shots, cues and a script. */
function longTalk(): Project {
  let doc = newProject({ name: 'Long talk', id: 'proj_long', canvas: { width: 1920, height: 1080 }, now: '2026-12-01T00:00:00.000Z' });
  doc.settings = { ...doc.settings, safeZone: 'none' };
  const lane = (k: string) => doc.lanes.find((l) => l.kind === k)!.id;
  const ops: Op[] = [
    { op: 'addMedia', media: media('cam', 'video', 120, { width: 1920, height: 1080 }) },
    { op: 'addMedia', media: media('mic', 'audio', 120) },
    { op: 'addMedia', media: media('scr', 'video', 120, { width: 2560, height: 1440 }) },
    { op: 'addMedia', media: media('broll', 'video', 10, { width: 1920, height: 1080 }) },
    { op: 'addMedia', media: media('music', 'audio', 200) },
    { op: 'addMedia', media: media('unused', 'video', 5, { width: 1920, height: 1080 }) },
    { op: 'addClip', laneId: lane('camera'), clip: newClip({ id: 'cam1', kind: 'media', mediaId: 'cam', start: 0, in: 0, out: 120 * S, audio: { ...defaultAudio(), muted: true } }) },
    { op: 'addClip', laneId: lane('voice'), clip: newClip({ id: 'mic1', kind: 'media', mediaId: 'mic', start: 0, in: 0, out: 120 * S, audio: defaultAudio() }) },
    { op: 'addClip', laneId: lane('screen'), clip: newClip({ id: 'scr1', kind: 'media', mediaId: 'scr', start: 50 * S, in: 50 * S, out: 60 * S }) },
    { op: 'addClip', laneId: lane('broll'), clip: newClip({ id: 'br1', kind: 'media', mediaId: 'broll', start: 100 * S, in: 0, out: 5 * S }) },
    { op: 'addClip', laneId: lane('music'), clip: newClip({ id: 'mu1', kind: 'media', mediaId: 'music', start: 0, in: 0, out: 120 * S, audio: { ...defaultAudio(), gainDb: { value: -14 } } }) },
    { op: 'addClip', laneId: lane('titles'), clip: newClip({ id: 'ti1', kind: 'text', start: 80 * S, in: 0, out: 3 * S, text: { content: 'Outside', font: 'Inter', size: 80, weight: 800, color: '#fff', align: 'center', lineHeight: 1, maxWidth: 0.8 } }) },
    { op: 'addLane', lane: newLane('camera', { id: 'lane_spk', name: SPEAKER_LANE }), index: 4 },
    { op: 'addClip', laneId: 'lane_spk', clip: newClip({ id: 'spk1', kind: 'media', mediaId: 'cam', start: 35 * S, in: 35 * S, out: 45 * S, audio: { ...defaultAudio(), muted: true }, transform: { ...newClip({ kind: 'text', start: 0, out: 1 }).transform, scale: { value: 1.6 } }, meta: { speakerLayout: 'cam1', panel: 0 } }) },
    { op: 'updateLane', id: lane('music'), patch: { locked: true } },
    { op: 'addMarker', marker: { id: 'mk_zoom', t: 45 * S, kind: 'cue', label: 'ZOOM' } },
    { op: 'addMarker', marker: { id: 'mk_late', t: 100 * S, kind: 'note', label: 'later' } },
    { op: 'setMeta', patch: { scriptText: 'A long script that does not match any one short.', transcript: [{ mediaId: 'mic', language: 'en', words: transcript() }] } },
  ];
  return applyOps(doc, ops).doc;
}

const faceAt = (x: number): FaceSample[] => Array.from({ length: 121 }, (_, i) => ({ t: i, faces: [{ x: x - 0.05, y: 0.3, w: 0.1, h: 0.2, c: 0.9 }] }));
const words = (d: Project) => timelineWords(d).map((w) => w.text);

describe('planShort', () => {
  const source = longTalk();
  const snapshot = JSON.stringify(source);
  const spec = { start: 30 * S, end: 70 * S, title: 'Why nobody saves' };
  const { doc, report } = planShort(source, spec, { faces: { cam: faceAt(0.7) }, index: 2, id: 'proj_short', now: '2026-12-07T00:00:00.000Z' });

  it('is a valid vertical project of only that moment, and the source is untouched', () => {
    expect(validateProject(doc)).toEqual([]);
    expect(JSON.stringify(source)).toBe(snapshot);
    expect([doc.canvas.width, doc.canvas.height]).toEqual([1080, 1920]);
    expect([doc.id, doc.name, doc.createdAt]).toEqual(['proj_short', 'Long talk short 2: Why nobody saves', '2026-12-07T00:00:00.000Z']);
    expect(report.name).toBe(shortName('Long talk', 2, 'Why nobody saves'));
    expect(doc.settings.safeZone).toBe('reels');
    expect(doc.scriptText).toBeUndefined();
    // Same words as the source between 30 and 70 s, minus the filler.
    const src = timelineWords(source).filter((w) => w.start >= 30 * S && w.end <= 70 * S).map((w) => w.text).filter((w) => w !== 'um');
    expect(words(doc)).toEqual(src);
    expect(src.length).toBeGreaterThan(60);
    expect(timelineWords(source).some((w) => w.text === 'um' && w.start > 30 * S && w.end < 70 * S)).toBe(true);
  });

  it('cuts pauses and fillers, captions it and reports the numbers', () => {
    const len = timelineDuration(doc);
    expect(report.durationUs).toBe(len);
    expect(report.removedUs).toBeGreaterThan(3 * S);
    expect(len).toBeLessThanOrEqual(40 * S - report.removedUs + 1000);
    // No pause in the short is longer than AutoCut leaves (0.35 s), and it starts right on the first word.
    const ws = timelineWords(doc);
    for (let i = 0; i < ws.length - 1; i++) expect(ws[i + 1]!.start - ws[i]!.end).toBeLessThanOrEqual(350_000 + 1000);
    expect(ws[0]!.start).toBeLessThanOrEqual(80_000 + 1000);
    expect(report.autoCuts).toBeGreaterThanOrEqual(7); // one per sentence gap (5 s sentences in 40 s), the filler, and the edges
    const caps = doc.lanes.find((l) => l.kind === 'captions')!.clips;
    expect(caps.length).toBe(report.captions);
    expect(caps.length).toBeGreaterThan(15);
    expect(caps.map((c) => c.text!.content).join(' ').split(' ')).toEqual(words(doc));
    // Every lane ends with the short: music on a locked lane was trimmed too, and the lane is still locked.
    const music = doc.lanes.find((l) => l.kind === 'music')!;
    expect(music.locked).toBe(true);
    expect(clipEnd(music.clips[music.clips.length - 1]!)).toBeLessThanOrEqual(len);
    // The ZOOM cue at 45 s sits on the "um", which AutoCut removes; the punch-in moves to the next word.
    expect(report.zooms).toBe(1);
    const zoomed = doc.lanes.find((l) => l.kind === 'camera')!.clips.filter((c) => c.effects.some((e) => e.type === 'zoom'));
    expect(zoomed).toHaveLength(1);
    expect(report.words).toBe(words(doc).length);
  });

  it('follows the face on wide camera clips and letterboxes the screen recording', () => {
    const cams = doc.lanes.find((l) => l.kind === 'camera')!.clips;
    expect(cams.length).toBeGreaterThan(5);
    expect(report.reframed).toBe(cams.length);
    expect(report.centered).toBe(0);
    for (const c of cams) {
      expect(c.fit ?? 'cover').toBe('cover');
      expect(c.transform.x.keyframes!.length).toBeGreaterThan(0);
      // Face right of centre (x 0.7): the picture moves left by (0.5 - 0.7) of its scaled width, inside the crop.
      const scaled = 1920 * (1920 / 1080);
      for (const k of c.transform.x.keyframes!) expect(k.v).toBe(Math.round(Math.max(-(scaled - 1080) / 2, (0.5 - 0.7) * scaled)));
    }
    const scr = doc.lanes.find((l) => l.kind === 'screen')!.clips;
    expect(scr.length).toBeGreaterThan(0);
    for (const c of scr) expect(c.fit).toBe('contain');
    const centred = planShort(source, spec).report;
    expect([centred.reframed, centred.centered > 0]).toEqual([0, true]);
  });

  it('drops what the short does not use and says where it came from', () => {
    expect(Object.keys(doc.media).sort()).toEqual(['cam', 'mic', 'music', 'scr']);
    expect(doc.transcript!.map((t) => t.mediaId)).toEqual(['mic']);
    expect(doc.lanes.some((l) => l.name.startsWith(SPEAKER_LANE))).toBe(false);
    expect(doc.lanes.flatMap((l) => l.clips).some((c) => (c.meta as { speakerLayout?: string } | undefined)?.speakerLayout)).toBe(false);
    expect(report.speakerShotsDropped).toBe(1);
    expect(doc.markers.some((m) => m.label === 'later')).toBe(false);
    const from = doc.markers.find((m) => m.kind === 'note' && m.t === 0)!;
    expect(from.label).toBe('From "Long talk", 0:30 to 1:10');
    expect(from.data).toEqual({ shortOf: 'proj_long', sourceStart: 30 * S, sourceEnd: 70 * S });
  });

  it('puts the title over the first 3 seconds near the top, unless told not to', () => {
    const t = doc.lanes.find((l) => l.kind === 'titles')!.clips.find((c) => (c.meta as { shortTitle?: boolean } | undefined)?.shortTitle)!;
    expect([t.start, clipEnd(t), t.text!.content]).toEqual([0, 3 * S, 'Why nobody saves']);
    // Centred in the upper part of the frame, below the platform's top bar (Reels keeps the top 12% clear).
    expect(t.transform.y.value).toBeLessThan(-960 + 0.3 * 1920);
    expect(t.transform.y.value).toBeGreaterThan(-960 + 0.12 * 1920);
    const none = planShort(source, spec, { hookTitle: false }).doc;
    expect(none.lanes.find((l) => l.kind === 'titles')!.clips).toEqual([]);
    // A title already at the start of the moment is kept, not covered.
    const own = planShort(source, { start: 79 * S, end: 95 * S, title: 'Other' }).doc;
    const titles = own.lanes.find((l) => l.kind === 'titles')!.clips;
    // (AutoCut's ripple can split that title at a cut; every piece is still the original title.)
    expect(titles.length).toBeGreaterThan(0);
    expect(new Set(titles.map((c) => c.text!.content))).toEqual(new Set(['Outside']));
  });

  it('refuses a range outside the timeline or under a second', () => {
    const bad = (s: number, e: number) => { try { planShort(source, { start: s, end: e }); return null; } catch (err) { return (err as { code?: string }).code; } };
    expect(bad(10 * S, 10.5 * S)).toBe('INVALID_RANGE');
    expect(bad(50 * S, 40 * S)).toBe('INVALID_RANGE');
    expect(bad(110 * S, 200 * S)).toBe('INVALID_RANGE');
    expect(bad(-1, 5 * S)).toBe('INVALID_RANGE');
    expect(bad(0, timelineDuration(source))).toBeNull();
  });
});

async function call(ctx: TestCtx, name: string, args: Record<string, unknown>) {
  const r = await callTool(ctx, name, args);
  return r;
}

describe('find_moments and make_shorts tools', () => {
  it('find_moments returns ranked moments whose scores add up, and changes nothing', async () => {
    const ctx = makeCtx();
    const before = JSON.stringify(ctx.getDoc());
    const r = await call(ctx, 'find_moments', { count: 2, minLength: 5, maxLength: 12 });
    expect(r.ok).toBe(true);
    const data = (r as { data: { moments: Array<{ rank: number; start: number; end: number; duration: number; score: number; why: Array<{ points: number }> }> } }).data;
    expect(data.moments.length).toBeGreaterThan(0);
    data.moments.forEach((m, i) => {
      expect(m.rank).toBe(i + 1);
      expect(m.duration).toBeGreaterThanOrEqual(5);
      expect(m.duration).toBeLessThanOrEqual(12);
      expect(m.score).toBe(Math.max(0, Math.min(100, BASE_SCORE + m.why.reduce((n, w) => n + w.points, 0))));
    });
    expect(JSON.stringify(ctx.getDoc())).toBe(before);
    expect(ctx.approvals).toHaveLength(0);
  });

  it('find_moments explains what is missing', async () => {
    const ctx = makeCtx();
    ctx.history.apply([{ op: 'setMeta', patch: {}, unset: ['transcript'] }], 'drop transcript');
    expect(((await call(ctx, 'find_moments', {})) as { error: { code: string } }).error.code).toBe('NO_TRANSCRIPT');
    const r2 = (await call(makeCtx(), 'find_moments', { minLength: 30, maxLength: 32 })) as { error: { code: string; message: string } };
    expect(r2.error.code).toBe('INVALID_ARGS');
    const none = (await call(makeCtx(), 'find_moments', {})) as { data: { moments: unknown[]; next: string } };
    expect(none.data.moments).toEqual([]);
    expect(none.data.next).toMatch(/Try a wider range/);
  });

  it('make_shorts asks once, makes vertical projects, leaves the open one alone and can export', async () => {
    const ctx = makeCtx();
    const before = JSON.stringify(ctx.getDoc());
    const r = await call(ctx, 'make_shorts', { shorts: [{ start: 0.3, end: 6.4, title: 'Stop typing plain prompts' }, { start: 6.9, end: 12.5 }], exportPreset: 'reels-30', captionStyle: 'boxed' });
    expect(r.ok, JSON.stringify(r)).toBe(true);
    const data = (r as { data: { applied: boolean; shorts: Array<{ name: string; project: string; duration: number; captions: number; exportJob?: string }> } }).data;
    expect(ctx.approvals).toHaveLength(1);
    expect(ctx.approvals[0]!.summary).toBe('Make 2 shorts and export them: Stop typing plain prompts; 6.9 to 12.5 s');
    expect(JSON.stringify(ctx.getDoc())).toBe(before);
    expect(ctx.made).toHaveLength(2);
    expect(data.shorts.map((s) => s.name)).toEqual(['Fixture reel short 1: Stop typing plain prompts', 'Fixture reel short 2: 0:07 to 0:13']);
    for (const [i, m] of ctx.made.entries()) {
      expect(validateProject(m.doc)).toEqual([]);
      expect([m.doc.canvas.width, m.doc.canvas.height]).toEqual([1080, 1920]);
      expect(data.shorts[i]!.project).toBe(m.dir);
      expect(data.shorts[i]!.captions).toBeGreaterThan(0);
      expect(data.shorts[i]!.exportJob).toMatch(/^exp_/);
      expect(m.doc.lanes.find((l) => l.kind === 'captions')!.clips[0]!.text!.styleId).toBe('boxed');
    }
  });

  it('make_shorts dry run and a decline make nothing; bad ranges fail plainly', async () => {
    const ctx = makeCtx();
    const dry = (await call(ctx, 'make_shorts', { shorts: [{ start: 0.3, end: 6.4 }], dryRun: true })) as { data: { dryRun: boolean; shorts: Array<{ duration: number }> } };
    expect(dry.data.dryRun).toBe(true);
    expect(dry.data.shorts[0]!.duration).toBeGreaterThan(1);
    expect([ctx.made.length, ctx.approvals.length]).toEqual([0, 0]);
    const no = makeCtx();
    no.decide = () => ({ ok: false });
    const rej = (await call(no, 'make_shorts', { shorts: [{ start: 0.3, end: 6.4 }] })) as { data: { rejected: boolean } };
    expect(rej.data.rejected).toBe(true);
    expect(no.made).toHaveLength(0);
    const rev = makeCtx();
    const e1 = (await call(rev, 'make_shorts', { shorts: [{ start: 6, end: 2 }] })) as { error: { code: string; message: string } };
    expect(e1.error.code).toBe('INVALID_RANGE');
    const e2 = (await call(rev, 'make_shorts', { shorts: [{ start: 1, end: 3 }, { start: 15, end: 99 }] })) as { error: { code: string; message: string } };
    expect(e2.error.code).toBe('INVALID_RANGE');
    expect(e2.error.message).toMatch(/inside the timeline/);
    expect(rev.made).toHaveLength(0);
  });
});

describe('planShort with two people on camera', () => {
  // Person 1 (left) talks until 45 s, person 2 (right) until 56 s, a quick exchange (2 s turns) to 62 s, then person 1.
  const talk = (t: number): 0 | 1 => (t < 45 ? 0 : t < 56 ? 1 : t < 62 ? (Math.floor((t - 56) / 2) % 2 === 0 ? 0 : 1) : 0);
  const samples = Array.from({ length: 1200 }, (_, i) => {
    const t = i / 10;
    const open = (p: 0 | 1) => (talk(t) === p ? 0.05 + 0.04 * Math.sin(t * 17 + p) : 0.01 + 0.002 * Math.sin(t * 3));
    return { t, faces: [{ x: 0.2, y: 0.3, w: 0.09, h: 0.16, c: 1, m: open(0) }, { x: 0.7, y: 0.3, w: 0.09, h: 0.16, c: 1, m: open(1) }] };
  });
  const source = longTalk();
  const snapshot = JSON.stringify(source);
  const { doc, report } = planShort(source, { start: 30 * S, end: 70 * S, title: 'Two of us' }, { faces: { cam: faceAt(0.5) }, speakers: { cam: { samples } }, id: 'proj_two', now: '2026-12-08T00:00:00.000Z' });
  const spk = doc.lanes.filter((l) => l.name.startsWith(SPEAKER_LANE));
  const shots = spk.flatMap((l) => l.clips);

  it('cuts to whoever is talking on Speakers lanes over each camera piece, and leaves the source alone', () => {
    expect(JSON.stringify(source)).toBe(snapshot);
    expect(validateProject(doc)).toEqual([]);
    expect(report.speakerLayouts).toBeGreaterThan(0);
    expect(report.speakerShots).toBe(shots.length);
    expect(report.closeShots).toBeGreaterThan(0);
    expect(report.reframed).toBe(0);
    // Every shot belongs to a camera piece and stays inside it.
    const pieces = new Map(doc.lanes.filter((l) => l.kind === 'camera' && !l.name.startsWith(SPEAKER_LANE)).flatMap((l) => l.clips).map((c) => [c.id, c]));
    for (const s of shots) {
      const base = pieces.get((s.meta as { speakerLayout: string }).speakerLayout)!;
      expect(base).toBeTruthy();
      expect(s.start).toBeGreaterThanOrEqual(base.start);
      expect(clipEnd(s)).toBeLessThanOrEqual(clipEnd(base));
      expect(s.audio!.muted).toBe(true);
    }
  });

  it('shows the person who is talking in close shots, away from the turn changes', () => {
    const solo = shots.filter((c) => !/stacked/.test(c.name ?? ""));
    let checked = 0;
    for (const c of solo) {
      const mid = (c.in + (c.out - c.in) / 2) / S;
      if ([45, 56, 62].some((b) => Math.abs(mid - b) < 1.5) || (mid > 56 && mid < 62)) continue;
      expect([c.name, (c.meta as { panel: number }).panel]).toEqual([c.name, talk(mid)]);
      checked++;
    }
    expect(checked).toBeGreaterThanOrEqual(3);
  });

  it('stacks both people top and bottom in the quick exchange', () => {
    const stacked = shots.filter((c) => /stacked/.test(c.name ?? ""));
    expect(report.stackedShots).toBeGreaterThan(0);
    // Both people, top and bottom, during the 2 s back-and-forth; elsewhere only right at a change of speaker.
    const inExchange = stacked.filter((c) => c.in / S >= 55.5 && c.out / S <= 62.5);
    expect(inExchange.length).toBeGreaterThanOrEqual(2);
    expect(new Set(inExchange.map((c) => (c.meta as { panel: number }).panel))).toEqual(new Set([0, 1]));
    for (const c of stacked) expect([45, 56, 62].some((b) => c.in / S < b + 1.5 && c.out / S > b - 1.5) || (c.in / S >= 55.5 && c.out / S <= 62.5)).toBe(true);
  });

  it('falls back to following one face when only one person is on camera, and when told not to', () => {
    const one = samples.map((s) => ({ ...s, faces: [s.faces[0]!] }));
    const solo = planShort(source, { start: 30 * S, end: 70 * S }, { faces: { cam: faceAt(0.5) }, speakers: { cam: { samples: one } } });
    expect([solo.report.speakerLayouts, solo.report.reframed > 0]).toEqual([0, true]);
    expect(solo.doc.lanes.some((l) => l.name.startsWith(SPEAKER_LANE))).toBe(false);
    const none = planShort(source, { start: 30 * S, end: 70 * S }, { faces: { cam: faceAt(0.5) } });
    expect(none.report.speakerLayouts).toBe(0);
  });
});
