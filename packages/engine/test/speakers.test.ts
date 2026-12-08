import { describe, expect, it } from 'vitest';
import { newProject, newClip, applyOps, speakerLayoutOps, defaultAudio, validateProject, type Project } from '../src';
// The compositor's own placement math, so the test checks what will actually be drawn.
import { placeLayer } from '../../media/src/timeline/plan';

const S = 1_000_000;
const panels = [{ x: 0, y: 0, w: 0.5, h: 1 }, { x: 0.5, y: 0, w: 0.5, h: 1 }];
const faces = [{ x: 0.2, y: 0.3, w: 0.1, h: 0.2 }, { x: 0.7, y: 0.3, w: 0.1, h: 0.2 }];

function wide(canvas: { width: number; height: number }): Project {
  const doc = newProject({ name: 'Two people', canvas, now: '2026-12-08T00:00:00.000Z' });
  doc.media = { cam: { id: 'cam', path: '/m/cam.mp4', hash: 'hash_cam00000000', name: 'cam.mp4', kind: 'video', durationUs: 20 * S, width: 1920, height: 1080, hasAudio: true, hasVideo: true, addedAt: '' } };
  doc.lanes.find((l) => l.kind === 'camera')!.clips.push(newClip({ id: 'c1', kind: 'media', mediaId: 'cam', start: 0, in: 0, out: 20 * S, audio: defaultAudio() }));
  return doc;
}
const quad = (doc: Project, id: string) => {
  const c = doc.lanes.flatMap((l) => l.clips).find((x) => x.id === id)!;
  return placeLayer(c, 0, 1920, 1080, doc.canvas.width, doc.canvas.height, { zoom: 1, shake: { x: 0, y: 0 }, color: null, lut: null, lutStrength: 0, blur: 0, key: null, mask: null } as never, { scale: 1, dx: 0, dy: 0, opacity: 1, blur: 0 } as never);
};

describe('speaker layout in a tall frame', () => {
  const shots = [{ kind: 'solo' as const, panel: 0, start: 0, end: 5 * S, zoom: 1 }, { kind: 'all' as const, start: 5 * S, end: 9 * S }, { kind: 'solo' as const, panel: 1, start: 9 * S, end: 20 * S, zoom: 1.2 }];

  it('stacks everyone in rows in 9:16, each filling the full width and half the height', () => {
    const doc = wide({ width: 1080, height: 1920 });
    const r = speakerLayoutOps(doc, 'c1', { panels, faces, shots });
    const out = applyOps(doc, r.ops).doc;
    expect(validateProject(out)).toEqual([]);
    const made = out.lanes.flatMap((l) => l.clips).filter((c) => (c.meta as { speakerLayout?: string } | undefined)?.speakerLayout === 'c1');
    const stacked = made.filter((c) => c.start === 5 * S).sort((a, b) => (a.meta as { panel: number }).panel - (b.meta as { panel: number }).panel);
    expect(stacked.map((c) => c.name)).toEqual(['Person 1 (stacked)', 'Person 2 (stacked)']);
    const [top, bottom] = stacked.map((c) => quad(out, c.id));
    for (const q of [top!, bottom!]) { expect(Math.abs(q.w - 1080)).toBeLessThan(0.5); expect(Math.abs(q.h - 960)).toBeLessThan(0.5); expect(Math.abs(q.cx - 540)).toBeLessThan(0.5); }
    expect(Math.abs(top!.cy - 480)).toBeLessThan(0.5);
    expect(Math.abs(bottom!.cy - 1440)).toBeLessThan(0.5);
    // Close shots fill the whole tall frame.
    const solo = made.find((c) => c.start === 0)!;
    const q = quad(out, solo.id);
    expect([Math.round(q.w), Math.round(q.h)]).toEqual([1080, 1920]);
  });

  it('keeps side-by-side columns in a wide frame, and follows an explicit stack', () => {
    const doc = wide({ width: 1920, height: 1080 });
    const out = applyOps(doc, speakerLayoutOps(doc, 'c1', { panels, faces, shots }).ops).doc;
    const cols = out.lanes.flatMap((l) => l.clips).filter((c) => c.start === 5 * S && (c.meta as { speakerLayout?: string } | undefined)?.speakerLayout);
    expect(cols.map((c) => c.name).sort()).toEqual(['Person 1 (side by side)', 'Person 2 (side by side)']);
    expect(cols.map((c) => Math.round(quad(out, c.id).w))).toEqual([960, 960]);
    const tall = wide({ width: 1080, height: 1920 });
    const forced = applyOps(tall, speakerLayoutOps(tall, 'c1', { panels, faces, shots, stack: 'columns' }).ops).doc;
    expect(forced.lanes.flatMap((l) => l.clips).filter((c) => c.start === 5 * S && c.meta).map((c) => Math.round(quad(forced, c.id).w))).toEqual([540, 540]);
  });
});
