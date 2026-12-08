// Upscaling a clip: what this Mac's upscalers take for its size (asked once per size), the one-time 4x model download,
// and the swap to the sharper copy as one undo step.
import { create } from 'zustand';
import { findClip, planUpscale, type UpscaleOptions } from '@director/engine';
import { invoke, onEvent } from '../../../shell/bridge';
import { useShell } from '../../../shell/store';
import { useProject } from '../../project/store';

interface UpscaleState {
  /** The native answer per source size ("640x360"), or null while it is being asked. */
  options: Record<string, UpscaleOptions | null>;
  /** 0..1 while the 4x model downloads, else null. */
  download: number | null;
  /** 0..1 while an upscale runs, else null. */
  progress: number | null;
}
export const useUpscale = create<UpscaleState>(() => ({ options: {}, download: null, progress: null }));

onEvent('job:progress', (p) => {
  if (p.kind === 'upscale-model') useUpscale.setState({ download: p.ratio ?? 0 });
  else if (p.kind === 'upscale') useUpscale.setState({ progress: p.ratio ?? 0 });
});

const key = (w: number, h: number) => `${w}x${h}`;

/** What the upscalers take for this size. Asked once; when the native check fails, the engine's rule stands in. */
export async function upscaleOptions(width: number, height: number): Promise<UpscaleOptions> {
  const k = key(width, height);
  const known = useUpscale.getState().options[k];
  if (known) return known;
  let o: UpscaleOptions;
  try {
    const l = await invoke('video:upscaleLimits', { width, height });
    o = { scales: l.scales, large: l.large.supported ? { fits: l.large.fits, model: l.large.model } : null };
  } catch {
    o = {};
  }
  useUpscale.setState((s) => ({ options: { ...s.options, [k]: o } }));
  return o;
}

/** Ask (or re-ask) for a size in the background, for the inspector. */
export function wantOptions(width: number, height: number): void {
  const k = key(width, height);
  if (k in useUpscale.getState().options) return;
  useUpscale.setState((s) => ({ options: { ...s.options, [k]: null } }));
  void upscaleOptions(width, height).catch(() => undefined);
}

/** Download the 4x model from Apple (one time). Progress shows on the button; every size is asked again after. */
export async function downloadUpscaler(): Promise<void> {
  useUpscale.setState({ download: 0 });
  try {
    await invoke('video:upscaleModel', {});
  } finally {
    useUpscale.setState({ download: null, options: {} });
  }
}

export interface UpscaleReport { scale: number; width: number; height: number; from: string; downloaded: boolean }

/**
 * Swap a video clip to a sharper upscaled copy: 1.5x, 2x or 4x, picked from how much the frame enlarges it unless
 * `scale` says. 4x needs its model; `download` fetches it first (only when the person asked). One undo step.
 */
export async function upscaleClip(clipId: string, scale?: number, opts: { download?: boolean } = {}): Promise<UpscaleReport> {
  const doc = useProject.getState().doc!;
  const clip = findClip(doc, clipId)?.clip;
  if (!clip || !clip.mediaId) throw Object.assign(new Error('Pick a video clip to upscale.'), { code: 'NOT_FOUND' });
  const m = doc.media[clip.mediaId]!;
  const options = m.width && m.height ? await upscaleOptions(m.width, m.height) : {};
  const plan = planUpscale(m, doc.canvas, clip, options, scale);
  if (!plan.ok) throw Object.assign(new Error(plan.reason), { code: plan.code });
  const toast = useShell.getState().toast;
  let downloaded = false;
  if (plan.needsModel) {
    if (!opts.download) throw Object.assign(new Error('The 4x upscaler needs a one-time download from Apple first.'), { code: 'MODEL_NEEDED' });
    toast('Downloading the 4x upscaler from Apple (one time)', 'info');
    await downloadUpscaler();
    downloaded = true;
  }
  toast(`Upscaling ${m.width}x${m.height} to ${plan.width}x${plan.height} on this Mac`, 'info');
  useUpscale.setState({ progress: 0 });
  let res;
  try { res = await invoke('video:upscale', { path: m.path, scale: plan.scale as 1.5 | 2 | 4, projectDir: useProject.getState().dir ?? undefined }); } finally { useUpscale.setState({ progress: null }); }
  const [imp] = await invoke('media:import', { paths: [res.path], projectDir: useProject.getState().dir ?? undefined, role: m.role });
  if (!imp?.ok) throw Object.assign(new Error(imp?.error ?? 'the upscaled copy could not be added'), { code: 'JOB_FAILED' });
  const cur = useProject.getState().doc!;
  const media = { ...imp.media, name: `${m.name} (upscaled ${plan.scale}x)` };
  const ok = useProject.getState().apply([...(cur.media[media.id] ? [] : [{ op: 'addMedia' as const, media }]), { op: 'updateClip', id: clip.id, patch: { mediaId: media.id } }], `Upscale ${plan.scale}x`);
  if (!ok) throw Object.assign(new Error('The timeline changed while upscaling; nothing was swapped. Try again.'), { code: 'CONFLICT' });
  toast(`Upscaled to ${media.width}x${media.height}. The clip now uses the sharper copy.`, 'ok', { action: { label: 'Undo', run: () => useProject.getState().undo() } });
  return { scale: plan.scale, width: media.width ?? 0, height: media.height ?? 0, from: `${m.width}x${m.height}`, downloaded };
}
