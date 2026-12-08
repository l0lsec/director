import { create } from 'zustand';
import { clipEnd, type FaceSample, type Project } from '@director/engine';
import { findMoments, snapMoment, timelineWords, DEFAULT_CAPTIONS, MOMENT_LENGTHS, type Moment } from '@director/analysis';
import { loadResults, recordMadeShort } from './posts';
import { planShort, shortName, type MadeShort, type MakeShortsOptions, type ShortOptions, type ShortSpec } from '@director/agent';
import type { DroppedMoment } from '@director/ai';
import { invoke } from '../../../shell/bridge';
import { useShell } from '../../../shell/store';
import { plainError, plainReason } from '../../../shell/errors';
import { useBrand, loadBrands } from '../../../shell/library';
import { useProject } from '../../project/store';
import { ensureTranscripts } from '../transcript/transcripts';
import { enqueueExport } from '../../export/queue';
import { exportPath, exportFileStem } from '../../export/paths';
import { seek, togglePlay, pause, getPlayer } from '../player';
import { useEdit, setEdit } from '../store';
import { registerCommands } from '../../palette/registry';

export type Picker = 'claude' | 'local';
export type LengthKey = keyof typeof MOMENT_LENGTHS;

export interface FindOptions { count: number; length: LengthKey; picker: Picker; goal?: string }
export interface MadeEntry extends MadeShort { doc: Project; trashed?: boolean; postId?: string }

interface ShortsState {
  phase: 'idle' | 'transcribing' | 'finding' | 'review' | 'making' | 'done';
  moments: Moment[];
  /** Ids of the moments to make, and titles the person edited. */
  keep: string[];
  titles: Record<string, string>;
  /** Claude picks that were left out, with why. */
  dropped: DroppedMoment[];
  pickedBy: Picker | null;
  costUsd: number;
  /** The project and revision the moments were found in (a later edit marks them as possibly stale). */
  sourceId: string | null;
  sourceDir: string | null;
  sourceName: string | null;
  sourceRevision: number;
  progress: { done: number; total: number; label: string } | null;
  made: MadeEntry[];
  error: { text: string; retry: 'find' | 'make'; settings?: boolean } | null;
}

const initial: ShortsState = { phase: 'idle', moments: [], keep: [], titles: {}, dropped: [], pickedBy: null, costUsd: 0, sourceId: null, sourceDir: null, sourceName: null, sourceRevision: 0, progress: null, made: [], error: null };
export const useShorts = create<ShortsState>(() => initial);
const set = useShorts.setState;
const toast = (m: string, k: 'ok' | 'info' | 'error' = 'info', action?: { label: string; run: () => unknown }) => useShell.getState().toast(m, k, action ? { action } : undefined);

/** mm:ss (or h:mm:ss) for a time in microseconds. */
export function clock(us: number): string {
  const t = Math.max(0, Math.round(us / 1e6));
  const h = Math.floor(t / 3600), m = Math.floor(t / 60) % 60, s = t % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

/** Transcribe if needed, then find moments on this Mac or with Claude. Results land in the store for review. */
export async function findShortMoments(o: FindOptions): Promise<Moment[]> {
  const doc0 = useProject.getState().doc;
  if (!doc0) throw new Error('Open a project first');
  set({ error: null, phase: 'transcribing', progress: null });
  try {
    await ensureTranscripts();
    const doc = useProject.getState().doc!;
    const words = timelineWords(doc);
    if (!words.length) throw Object.assign(new Error('There is no speech on the timeline to find moments in.'), { code: 'NO_SPEECH' });
    set({ phase: 'finding' });
    const range = MOMENT_LENGTHS[o.length]!;
    let moments: Moment[], dropped: DroppedMoment[] = [], costUsd = 0;
    if (o.picker === 'claude') {
      const brandId = useBrand.getState().activeId ?? (await loadBrands());
      const r = await invoke('claude:moments', { words: words.map((w) => ({ text: w.text, start: w.start, end: w.end })), count: o.count, minSec: range.minSec, maxSec: range.maxSec, goal: o.goal || undefined, brandId });
      ({ moments, dropped, costUsd } = r);
    } else {
      // Ranked with what this brand's posted shorts showed, once there are enough of them.
      const { model } = await loadResults();
      moments = findMoments(words, { count: o.count, ...range }, model?.ready ? model : null);
    }
    const p = useProject.getState();
    set({ phase: 'review', moments, keep: moments.map((m) => m.id), titles: {}, dropped, costUsd, pickedBy: o.picker, sourceId: doc.id, sourceDir: p.dir, sourceName: doc.name, sourceRevision: p.revision, progress: null });
    return moments;
  } catch (e) {
    const code = (e as { code?: string }).code;
    set({ phase: useShorts.getState().moments.length ? 'review' : 'idle', error: { text: plainError(e, 'Finding moments'), retry: 'find', settings: code === 'CLAUDE_NO_KEY' || code === 'CLAUDE_AUTH' } });
    throw e;
  }
}

/** Numbers already used for shorts of this recording, so a second batch continues the count. */
async function nextIndex(sourceName: string): Promise<number> {
  const prefix = `${sourceName} short `;
  const list = await invoke('project:list', {}).catch(() => []);
  let max = 0;
  for (const p of list) if (p.name.startsWith(prefix)) { const n = Number.parseInt(p.name.slice(prefix.length), 10); if (n > max) max = n; }
  return max + 1;
}

/**
 * Make each stretch of the open timeline into its own short project: track faces in the wide camera media
 * those stretches use (once per file, cached), build each short, save it as a new project and, if asked,
 * queue its export. The open project does not change. Used by the Shorts panel and the make_shorts tool.
 */
export async function makeShorts(specs: ShortSpec[], o: MakeShortsOptions, onProgress?: (p: { done: number; total: number; label: string }) => void): Promise<MadeEntry[]> {
  const doc = useProject.getState().doc;
  if (!doc) throw new Error('Open a project first');
  const projectDir = useProject.getState().dir ?? undefined;
  const captionStyle = o.captionStyle ?? ((await invoke('settings:get', { key: 'captions.style' })) as string | null) ?? DEFAULT_CAPTIONS.styleId;
  const faces: Record<string, FaceSample[]> = {};
  const speakers: NonNullable<ShortOptions['speakers']> = {};
  if (o.reframe !== false) {
    // Wide camera media under any of the stretches.
    const ids = new Set<string>();
    for (const lane of doc.lanes.filter((l) => l.kind === 'camera')) for (const c of lane.clips) {
      const m = c.mediaId ? doc.media[c.mediaId] : undefined;
      if (m?.kind === 'video' && m.width && m.height && m.width / m.height > 9 / 16 + 0.01 && specs.some((s) => c.start < s.end && clipEnd(c) > s.start)) ids.add(m.id);
    }
    let i = 0;
    for (const id of ids) {
      onProgress?.({ done: 0, total: specs.length, label: `Finding the speaker in ${doc.media[id]!.name}${ids.size > 1 ? ` (${++i} of ${ids.size})` : ''}` });
      // Without face tracking (no face, or the tracker is unavailable) the short is centred instead.
      try { faces[id] = await invoke('video:faces', { path: doc.media[id]!.path, projectDir }); } catch (e) { console.warn('[shorts] face tracking', e); }
      // Two or more people in most of the frames: watch whose lips move, so each short cuts to whoever is talking.
      const track = faces[id];
      if (o.speakers !== false && track?.length && track.filter((s) => s.faces.length >= 2).length >= track.length * 0.3) {
        onProgress?.({ done: 0, total: specs.length, label: `Seeing who talks when in ${doc.media[id]!.name}` });
        try { speakers[id] = await invoke('video:speakers', { path: doc.media[id]!.path, projectDir }); } catch (e) { console.warn('[shorts] speaker tracking', e); }
      }
    }
  }
  const first = await nextIndex(doc.name);
  const words = timelineWords(doc);
  const made: MadeEntry[] = [];
  for (const [i, spec] of specs.entries()) {
    const index = first + i;
    onProgress?.({ done: i, total: specs.length, label: `Making short ${i + 1} of ${specs.length}${spec.title ? `: ${spec.title}` : ''}` });
    const { doc: short, report } = planShort(doc, spec, { index, captionStyle, hookTitle: o.hookTitle, faces, speakers, name: shortName(doc.name, index, spec.title?.trim() || `${clock(spec.start)} to ${clock(spec.end)}`) });
    const saved = await invoke('project:createFrom', { doc: short });
    // Remember what the short was made from, so its results (once posted) can teach the next picks.
    const from = snapMoment(words, spec.start, spec.end, { count: 1, minSec: 1, maxSec: 3600 });
    const postId = await recordMadeShort({ title: spec.title?.trim() || report.title || short.name, projectDir: saved.dir, durationUs: report.durationUs, features: { parts: from?.parts ?? [], score: from?.score, hook: from?.hook, sourceStart: spec.start, sourceEnd: spec.end, source: doc.name } });
    let exportJobId: string | undefined, path: string | undefined;
    if (o.exportPreset) {
      path = await exportPath(`${exportFileStem(short.name)}.mp4`);
      exportJobId = enqueueExport(short, o.exportPreset, path, { loudness: true });
    }
    made.push({ dir: saved.dir, report, doc: short, ...(postId ? { postId } : {}), ...(exportJobId ? { exportJobId, exportPath: path } : {}) });
  }
  onProgress?.({ done: specs.length, total: specs.length, label: 'Done' });
  return made;
}

export interface MakeChoices { captionStyle?: string; hookTitle: boolean; reframe: boolean; speakers?: boolean; exportPreset?: string }

/** The panel's Make step: the kept moments, with the titles as edited, in time order. */
export async function makeChosenShorts(c: MakeChoices): Promise<MadeEntry[]> {
  const s = useShorts.getState();
  const chosen = s.moments.filter((m) => s.keep.includes(m.id)).sort((a, b) => a.start - b.start);
  if (!chosen.length) return [];
  if (useProject.getState().doc?.id !== s.sourceId) {
    set({ error: { text: `Making shorts did not work. Open "${s.sourceName ?? 'the long video'}" again first; these moments were found in it.`, retry: 'make' } });
    return [];
  }
  set({ phase: 'making', error: null, progress: { done: 0, total: chosen.length, label: 'Starting' } });
  try {
    const specs = chosen.map((m) => ({ start: m.start, end: m.end, title: (s.titles[m.id] ?? m.title).trim() }));
    const made = await makeShorts(specs, { captionStyle: c.captionStyle, hookTitle: c.hookTitle, reframe: c.reframe, speakers: c.speakers, exportPreset: c.exportPreset }, (p) => set({ progress: p }));
    set({ phase: 'done', made: [...made, ...useShorts.getState().made.filter((x) => !made.some((y) => y.dir === x.dir))], progress: null });
    toast(`${made.length} short${made.length === 1 ? '' : 's'} made as new projects${c.exportPreset ? ' and queued for export' : ''}.`, 'ok');
    return made;
  } catch (e) {
    set({ phase: 'review', progress: null, error: { text: plainError(e, 'Making shorts'), retry: 'make' } });
    throw e;
  }
}

/** Open a short in the editor (the long project is saved and closed first). */
export async function openShort(dir: string): Promise<void> {
  const p = useProject.getState();
  if (p.dir === dir) return;
  await p.flush();
  await p.close();
  await useProject.getState().open(dir);
  setEdit({ t: 0 });
}

/** Back to the recording the moments came from. */
export async function openSource(): Promise<void> {
  const dir = useShorts.getState().sourceDir;
  if (dir) await openShort(dir);
}

/** Move a made short to the Trash, with Undo (it is saved again from memory). */
export async function trashShort(dir: string): Promise<void> {
  const entry = useShorts.getState().made.find((m) => m.dir === dir);
  if (!entry) return;
  try {
    await invoke('project:trash', { dir });
    set((s) => ({ made: s.made.map((m) => (m.dir === dir ? { ...m, trashed: true } : m)) }));
    toast(`Moved "${entry.report.name}" to the Trash.`, 'info', { label: 'Undo', run: () => restoreShort(dir) });
  } catch (e) { toast(`Moving it to the Trash did not work. ${plainReason(e)}`, 'error', { label: 'Retry', run: () => trashShort(dir) }); }
}

/** Undo a move to the Trash: save the same short again as a project. */
export async function restoreShort(dir: string): Promise<void> {
  const entry = useShorts.getState().made.find((m) => m.dir === dir);
  if (!entry) return;
  try {
    const saved = await invoke('project:createFrom', { doc: entry.doc });
    set((s) => ({ made: s.made.map((m) => (m.dir === dir ? { ...m, dir: saved.dir, trashed: false } : m)) }));
    toast(`"${entry.report.name}" is back.`, 'ok');
  } catch (e) { toast(`Putting it back did not work. ${plainReason(e)}`, 'error', { label: 'Retry', run: () => restoreShort(dir) }); }
}

let stopAt: (() => void) | null = null;
/** Play one moment in the preview, stopping at its end. */
export function playMoment(m: { start: number; end: number }): void {
  stopAt?.();
  pause();
  seek(m.start);
  if (!getPlayer()) return;
  togglePlay();
  let started = false;
  const unsub = useEdit.subscribe((s) => {
    if (s.playing) started = true;
    if (s.t >= m.end) pause();
    // Stop watching once it reaches the end or the person pauses.
    if (s.t >= m.end || (started && !s.playing)) { unsub(); stopAt = null; }
  });
  stopAt = unsub;
}

export function resetShorts(): void { stopAt?.(); set({ ...initial, made: useShorts.getState().made }); }
export function setKeep(id: string, on: boolean): void { set((s) => ({ keep: on ? [...new Set([...s.keep, id])] : s.keep.filter((x) => x !== id) })); }
export function setTitle(id: string, title: string): void { set((s) => ({ titles: { ...s.titles, [id]: title } })); }

registerCommands([{ id: 'edit.shorts', title: 'Make shorts from this video', group: 'AI', description: 'Find the moments that stand on their own and make each a vertical, captioned short', run: () => { useShell.getState().setWorkspace('edit'); setEdit({ panel: 'shorts' }); } }]);
(globalThis as Record<string, unknown>).__directorShorts = { find: findShortMoments, makeChosen: makeChosenShorts, makeShorts, open: openShort, openSource, trash: trashShort, restore: restoreShort, state: () => useShorts.getState(), setKeep, setTitle, reset: resetShorts };
