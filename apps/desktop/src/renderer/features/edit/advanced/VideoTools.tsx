import { useState } from 'react';
import { RAMP_PRESETS, setRampOps, freezeFrameOps, reverseOps, pipOps, reframeKeyframes, uid, findClip, clipEnd, planUpscale, type Clip, type PipLayout } from '@director/engine';
import { useProject } from '../../project/store';
import { getEdit } from '../store';
import { invoke } from '../../../shell/bridge';
import { useShell } from '../../../shell/store';
import { reportError } from '../../../shell/errors';
import { registerEditExtensions } from '../inspector/extensions';
import { patchClip } from '../inspector/Inspector';
import { registerCommands } from '../../palette/registry';

const apply = (ops: Parameters<ReturnType<typeof useProject.getState>['apply']>[0], label: string) => useProject.getState().apply(ops, label);
const mediaOf = (clip: Clip) => useProject.getState().doc!.media[clip.mediaId!]!;
const dir = () => useProject.getState().dir ?? undefined;

export async function autoReframe(clip: Clip): Promise<boolean> {
  const m = mediaOf(clip);
  const track = await invoke('video:faces', { path: m.path, projectDir: dir() });
  if (!track.some((s) => s.faces.length)) { useShell.getState().toast('Auto reframe found no face to follow in this clip. Try a clip where your face is visible.', 'error'); return false; }
  const doc = useProject.getState().doc!;
  const x = reframeKeyframes(track, clip, { width: m.width ?? 1920, height: m.height ?? 1080 }, doc.canvas);
  return patchClip(clip.id, { fit: 'cover', transform: { ...clip.transform, x } }, 'Auto reframe');
}

export async function removeBackground(clip: Clip): Promise<boolean> {
  useShell.getState().toast('Finding the person in every frame', 'info');
  const matte = await invoke('video:segment', { path: mediaOf(clip).path, projectDir: dir() });
  return patchClip(clip.id, { effects: [...clip.effects.filter((e) => e.type !== 'matte'), { id: uid('fx'), type: 'matte', enabled: true, params: { path: matte } }] }, 'Remove background');
}

export async function stabilize(clip: Clip, smoothing = 15): Promise<boolean> {
  useShell.getState().toast('Stabilizing (two passes)', 'info');
  const res = await invoke('video:stabilize', { path: mediaOf(clip).path, smoothing, projectDir: dir() });
  const [imp] = await invoke('media:import', { paths: [res.path], projectDir: dir(), role: mediaOf(clip).role });
  if (!imp?.ok) throw Object.assign(new Error(imp?.error ?? 'the stabilized copy could not be added'), { code: 'JOB_FAILED' });
  const doc = useProject.getState().doc!;
  const media = { ...imp.media, name: `${mediaOf(clip).name} (stabilized)` };
  return apply([...(doc.media[media.id] ? [] : [{ op: 'addMedia' as const, media }]), { op: 'updateClip', id: clip.id, patch: { mediaId: media.id } }], 'Stabilize');
}

export interface UpscaleReport { scale: number; width: number; height: number; from: string }

/** Swap a video clip to a sharper upscaled copy (2x or 1.5x, picked from how much the frame enlarges it). One undo step. */
export async function upscaleClip(clipId: string, scale?: 2 | 1.5): Promise<UpscaleReport> {
  const doc = useProject.getState().doc!;
  const clip = findClip(doc, clipId)?.clip;
  if (!clip || !clip.mediaId) throw Object.assign(new Error('Pick a video clip to upscale.'), { code: 'NOT_FOUND' });
  const m = mediaOf(clip);
  const plan = planUpscale(m, doc.canvas, clip);
  if (!plan.ok && !(scale && plan.code === 'SHARP_ENOUGH')) throw Object.assign(new Error(plan.reason), { code: plan.code });
  const s = scale ?? (plan.ok ? plan.scale : 2);
  useShell.getState().toast(`Upscaling ${m.width}x${m.height} to ${Math.round(m.width! * s)}x${Math.round(m.height! * s)} on this Mac`, 'info');
  const res = await invoke('video:upscale', { path: m.path, scale: s, projectDir: dir() });
  const [imp] = await invoke('media:import', { paths: [res.path], projectDir: dir(), role: m.role });
  if (!imp?.ok) throw Object.assign(new Error(imp?.error ?? 'the upscaled copy could not be added'), { code: 'JOB_FAILED' });
  const cur = useProject.getState().doc!;
  const media = { ...imp.media, name: `${m.name} (upscaled ${s}x)` };
  const ok = apply([...(cur.media[media.id] ? [] : [{ op: 'addMedia' as const, media }]), { op: 'updateClip', id: clip.id, patch: { mediaId: media.id } }], `Upscale ${s}x`);
  if (!ok) throw Object.assign(new Error('The timeline changed while upscaling; nothing was swapped. Try again.'), { code: 'CONFLICT' });
  useShell.getState().toast(`Upscaled to ${media.width}x${media.height}. The clip now uses the sharper copy.`, 'ok', { action: { label: 'Undo', run: () => useProject.getState().undo() } });
  return { scale: s, width: media.width ?? 0, height: media.height ?? 0, from: `${m.width}x${m.height}` };
}

function Tools({ clip }: { clip: Clip }) {
  const [busy, setBusy] = useState('');
  const run = (label: string, fn: () => Promise<unknown> | unknown, what: string) => {
    setBusy(label);
    Promise.resolve().then(fn).catch((e) => reportError(e, what, () => run(label, fn, what))).finally(() => setBusy(''));
  };
  const doc = useProject((s) => s.doc)!;
  const media = clip.mediaId ? doc.media[clip.mediaId] : undefined;
  const up = media ? planUpscale(media, doc.canvas, clip) : null;
  const ramp = clip.speed.kind === 'ramp' ? Object.entries(RAMP_PRESETS).find(([, p]) => JSON.stringify(p.points) === JSON.stringify((clip.speed as { points: unknown }).points))?.[0] ?? 'custom' : '';
  return (
    <div className="col" style={{ gap: 6 }}>
      <div className="field"><label>Speed ramp</label>
        <select value={ramp} aria-label="Speed ramp" onChange={(e) => apply(setRampOps(doc, clip.id, e.target.value || null, getEdit().ripple), 'Speed ramp')}>
          <option value="">None</option>{Object.entries(RAMP_PRESETS).map(([k, p]) => <option key={k} value={k}>{p.label}</option>)}
        </select>
      </div>
      <div className="row" style={{ flexWrap: 'wrap' }}>
        <button className="mini" onClick={() => { try { apply(freezeFrameOps(doc, clip.id, getEdit().t), 'Freeze frame'); } catch (e) { reportError(e, 'Freeze frame'); } }}>Freeze frame</button>
        <button className={clip.reverse ? 'mini on' : 'mini'} onClick={() => apply(reverseOps(doc, clip.id), 'Reverse')}>Reverse</button>
      </div>
      <div className="field"><label>Layout</label>
        <select value="" aria-label="Picture in picture" onChange={(e) => e.target.value && apply(pipOps(doc, clip.id, e.target.value as PipLayout), 'Layout')}>
          <option value="">Picture in picture</option><option value="full">Full frame</option><option value="top-left">Top left</option><option value="top-right">Top right</option><option value="bottom-left">Bottom left</option><option value="bottom-right">Bottom right</option><option value="split-top">Split: top half</option><option value="split-bottom">Split: bottom half</option>
        </select>
      </div>
      <div className="row" style={{ flexWrap: 'wrap' }}>
        <button className="mini" disabled={!!busy} onClick={() => run('reframe', () => autoReframe(clip), 'Auto reframe')}>{busy === 'reframe' ? 'Tracking' : 'Auto reframe'}</button>
        <button className="mini" disabled={!!busy} onClick={() => run('bg', () => removeBackground(clip), 'Remove background')}>{busy === 'bg' ? 'Segmenting' : clip.effects.some((e) => e.type === 'matte') ? 'Background removed' : 'Remove background'}</button>
        <button className="mini" disabled={!!busy} onClick={() => run('stab', () => stabilize(clip), 'Stabilize')}>{busy === 'stab' ? 'Stabilizing' : 'Stabilize'}</button>
        <button className="mini" disabled={!!busy} title="Cut to whoever is talking: close shots, side by side for quick exchanges" onClick={() => run('speakers', () => runSpeakerLayout(clip.id), 'Speaker layout')}>{busy === 'speakers' ? 'Finding speakers' : 'Speaker layout'}</button>
        {up && <button className="mini" disabled={!!busy || !up.ok} data-testid="upscale" title={up.ok ? `A sharper ${up.width}x${up.height} copy (shown at ${up.magnified}x in this frame)` : up.reason} onClick={() => run('up', () => upscaleClip(clip.id), 'Upscale')}>{busy === 'up' ? 'Upscaling' : up.ok ? `Upscale ${up.scale}x` : 'Upscale'}</button>}
      </div>
    </div>
  );
}

/** Speaker layout from the inspector or palette, starting at the playhead when it is inside the clip. */
async function runSpeakerLayout(clipId: string) {
  const d = useProject.getState().doc;
  const c = d && findClip(d, clipId)?.clip;
  if (!c) return;
  const t = getEdit().t;
  try {
    const { speakerLayout } = await import('./speakers');
    const r = await speakerLayout(clipId, { from: t > c.start && t < clipEnd(c) - 1e6 ? t : undefined });
    if ('applied' in r && r.applied) useShell.getState().toast(`Speaker layout: ${r.shots} shots (${r.sideBySide} side by side) for ${r.people} ${r.people === 1 ? 'person' : 'people'}`, 'ok');
  } catch (e) { reportError(e, 'Speaker layout', () => runSpeakerLayout(clipId)); }
}

registerEditExtensions({ video: (clip) => <Tools clip={clip} /> });
registerCommands([
  { id: 'edit.freeze', title: 'Freeze frame', group: 'Edit', description: 'Hold the frame at the playhead for 1 s', run: () => { const d = useProject.getState().doc; const id = getEdit().selection[0]; if (d && id) apply(freezeFrameOps(d, id, getEdit().t), 'Freeze frame'); } },
  { id: 'edit.speakerLayout', title: 'Speaker layout', group: 'Edit', description: 'Cut to whoever is talking in the selected interview clip (from the playhead)', run: () => { const id = getEdit().selection[0]; if (id) void runSpeakerLayout(id); } },
  { id: 'edit.upscale', title: 'Upscale clip', group: 'Edit', description: 'A sharper 2x or 1.5x copy of the selected low-resolution video, made on this Mac', run: () => { const id = getEdit().selection[0]; if (!id) { useShell.getState().toast('Select a video clip to upscale first.', 'info'); return; } void upscaleClip(id).catch((e) => reportError(e, 'Upscale', () => upscaleClip(id))); } },
  { id: 'edit.reverse', title: 'Reverse clip', group: 'Edit', description: 'Play the selected clip backwards', run: () => { const d = useProject.getState().doc; const id = getEdit().selection[0]; if (d && id) apply(reverseOps(d, id), 'Reverse'); } },
]);
(globalThis as Record<string, unknown>).__directorVideoTools = { autoReframe, removeBackground, stabilize, upscaleClip };
