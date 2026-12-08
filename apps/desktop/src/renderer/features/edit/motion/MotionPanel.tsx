import { useEffect, useMemo, useState } from 'react';
import {
  MOTION_INFO, MOTION_TYPES, MOTION_DURATION, convertMotion, formatDuration, insertClipOps, itemsFromText, itemsToText, laneOfKind,
  motionFromText, motionIdeas, motionProblems, motionSummary, newClip, snapToFrame, type Clip, type MotionIdea, type MotionSpec, type MotionType,
} from '@director/engine';
import { timelineWords } from '@director/analysis';
import { seek } from '../player';
import { useProject } from '../../project/store';
import { getEdit, setEdit } from '../store';
import { useShell } from '../../../shell/store';
import { registerEditPanel } from '../panels';
import { registerEditExtensions } from '../inspector/extensions';
import { patchClip } from '../inspector/Inspector';
import { registerCommands } from '../../palette/registry';
import './motion.css';

const LENGTHS = [3, 4, 5, 6, 8, 10];
const label = (m: MotionSpec) => `${MOTION_INFO[m.type].label}: ${motionSummary(m)}`.slice(0, 120);

/** Put a motion graphic on the Graphics lane at the playhead, or at `atUs` (one undo step), and select it. */
export function addMotion(m: MotionSpec, seconds = MOTION_DURATION / 1e6, atUs?: number): string | null {
  const doc = useProject.getState().doc;
  if (!doc) return null;
  const problems = motionProblems(m);
  if (problems.length) { useShell.getState().toast(`That ${MOTION_INFO[m.type].noun} cannot be drawn yet: ${problems.join('; ')}.`, 'error'); return null; }
  const lane = laneOfKind(doc, 'graphics') ?? doc.lanes[0]!;
  const clip = newClip({ kind: 'motion', start: snapToFrame(atUs ?? getEdit().t, doc.canvas.fps), in: 0, out: Math.round(seconds * 1e6), name: label(m), motion: m });
  if (!useProject.getState().apply(insertClipOps(doc, lane.id, clip, false), `Add ${MOTION_INFO[m.type].noun}`)) return null;
  setEdit({ selection: [clip.id] });
  useShell.getState().toast(`Added a ${MOTION_INFO[m.type].noun} at ${formatDuration(clip.start)}. Edit it on the right.`, 'ok', { action: { label: 'Undo', run: () => useProject.getState().undo() } });
  return clip.id;
}

/** Ideas from what was said: each at its moment, with why, and an Add that places it there. */
function Ideas({ seconds }: { seconds: number }) {
  const doc = useProject((s) => s.doc);
  const words = useMemo(() => (doc ? timelineWords(doc) : []), [doc?.transcript, doc?.lanes]);
  const ideas = useMemo(() => motionIdeas(words), [words]);
  const [added, setAdded] = useState<string[]>([]);
  const key = (i: MotionIdea) => `${i.type}@${i.start}`;
  return (
    <div className="col motion-ideas" data-testid="motion-ideas">
      <div className="panel-title" style={{ padding: '6px 0 0' }}>Ideas from what you said</div>
      {!words.length && <p className="hint">Transcribe the voice (Cut, then Transcript) and ideas from what you said appear here: numbers, lists, steps and comparisons.</p>}
      {words.length > 0 && !ideas.length && <p className="hint">Nothing said so far reads as a number, a list, steps or a comparison.</p>}
      {ideas.map((i) => (
        <div key={key(i)} className="motion-idea" data-testid="motion-idea" data-type={i.type}>
          <button className="mini motion-idea-time" onClick={() => seek(i.start)} title="Go to where it is said">{formatDuration(i.start)}</button>
          <div className="motion-idea-body">
            <strong>{MOTION_INFO[i.type].label}</strong> <span className="hint">{i.why}</span>
            <div className="motion-idea-said">{motionSummary(i.spec).slice(0, 90)}</div>
          </div>
          <button className="mini" data-testid="motion-idea-add" disabled={added.includes(key(i))} title={`Adds it at ${formatDuration(i.start)}, where it is said`}
            onClick={() => { if (addMotion(i.spec, seconds, i.start)) setAdded([...added, key(i)]); }}>{added.includes(key(i)) ? 'Added' : 'Add'}</button>
        </div>
      ))}
    </div>
  );
}

export function MotionPanel() {
  const doc = useProject((s) => s.doc);
  const [text, setText] = useState('');
  const [seconds, setSeconds] = useState(MOTION_DURATION / 1e6);
  if (!doc) return null;
  const guess = text.trim() ? motionFromText(text) : null;
  const add = () => { if (guess && addMotion(guess, seconds)) setText(''); };
  return (
    <div className="col scroll motion-panel" data-testid="motion-panel">
      <label className="motion-label" htmlFor="motion-text">Describe it</label>
      <textarea id="motion-text" rows={4} value={text} onChange={(e) => setText(e.target.value)} data-testid="motion-text"
        onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); add(); } }}
        placeholder={'73% of people never save\n\nor one point per line, "Rent: 1400" lines for bars, "Idea -> Edit -> Post" for steps'} />
      <p className="hint" aria-live="polite" data-testid="motion-guess">{guess ? <>Makes a <strong>{MOTION_INFO[guess.type].noun}</strong>: {motionSummary(guess).slice(0, 90)}</> : 'Type or paste a line, a list, numbers or steps.'}</p>
      <div className="row">
        <label htmlFor="motion-len" className="hint">Length</label>
        <select id="motion-len" value={seconds} onChange={(e) => setSeconds(Number(e.target.value))}>{LENGTHS.map((s) => <option key={s} value={s}>{s} s</option>)}</select>
        <button className="primary" style={{ flex: 1 }} disabled={!guess} onClick={add} data-testid="motion-add" title={guess ? 'Adds it on the Graphics lane at the playhead (Cmd+Enter)' : 'Type something first'}>Add at playhead</button>
      </div>
      <div className="panel-title" style={{ padding: '6px 0 0' }}>Or start from</div>
      <div className="motion-types">
        {MOTION_TYPES.map((t) => (
          <button key={t} className="motion-type" data-motion-type={t} onClick={() => addMotion(motionFromText(MOTION_INFO[t].example), seconds)}>
            <strong>{MOTION_INFO[t].label}</strong><span>{MOTION_INFO[t].description}</span>
          </button>
        ))}
      </div>
      <Ideas seconds={seconds} />
    </div>
  );
}

/** The inspector's Motion graphic section: type, words, numbers and look, each change one undo step. */
function MotionFields({ clip }: { clip: Clip }) {
  const m = clip.motion!;
  const [error, setError] = useState<string | null>(null);
  const [itemsDraft, setItemsDraft] = useState(itemsToText(m));
  useEffect(() => { setItemsDraft(itemsToText(m)); setError(null); }, [clip.id, m.type, JSON.stringify(m.items)]);
  const set = (next: MotionSpec, what: string): boolean => {
    const p = motionProblems(next);
    if (p.length) { setError(`Not changed: ${p.join('; ')}.`); return false; }
    setError(null);
    return patchClip(clip.id, { motion: next, name: label(next) }, what);
  };
  const field = (k: 'title' | 'label' | 'prefix' | 'suffix', name: string, max: number) => (
    <div className="field"><label htmlFor={`mo-${k}`}>{name}</label>
      <input id={`mo-${k}`} type="text" maxLength={max} key={`${clip.id}-${k}-${m[k] ?? ''}`} defaultValue={m[k] ?? ''} data-testid={`motion-${k}`}
        onBlur={(e) => { const v = e.target.value.trim(); if (v !== (m[k] ?? '')) set({ ...m, [k]: v || undefined }, `Motion ${name.toLowerCase()}`); }}
        onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }} />
    </div>
  );
  return (
    <div className="col" data-testid="motion-fields" style={{ gap: 4 }}>
      <div className="field"><label htmlFor="mo-type">Type</label>
        <select id="mo-type" value={m.type} data-testid="motion-type" onChange={(e) => set(convertMotion(m, e.target.value as MotionType), 'Motion type')}>
          {MOTION_TYPES.map((t) => <option key={t} value={t}>{MOTION_INFO[t].label}</option>)}
        </select>
      </div>
      {m.type !== 'stat' && field('title', m.type === 'title' ? 'Words' : 'Heading', 200)}
      {m.type === 'stat' && (
        <>
          <div className="field"><label htmlFor="mo-value">Number</label>
            <input id="mo-value" type="number" key={`${clip.id}-v-${m.value}`} defaultValue={m.value} step="any" data-testid="motion-value"
              onBlur={(e) => { const v = Number(e.target.value); if (e.target.value.trim() && Number.isFinite(v) && v !== m.value) set({ ...m, value: v }, 'Motion number'); }}
              onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }} />
            <select aria-label="Decimals" value={m.decimals ?? 0} onChange={(e) => set({ ...m, decimals: Number(e.target.value) }, 'Motion decimals')}>{[0, 1, 2, 3].map((d) => <option key={d} value={d}>{d} dp</option>)}</select>
          </div>
          {field('prefix', 'Before', 12)}
          {field('suffix', 'After', 12)}
          {field('label', 'Line', 200)}
        </>
      )}
      {(m.type === 'list' || m.type === 'bars' || m.type === 'flow') && (
        <div className="field motion-items"><label htmlFor="mo-items">{m.type === 'bars' ? 'Bars' : m.type === 'flow' ? 'Steps' : 'Points'}</label>
          <textarea id="mo-items" rows={Math.min(6, Math.max(3, (m.items ?? []).length))} value={itemsDraft} data-testid="motion-items"
            placeholder={m.type === 'bars' ? 'Label: value, one per line' : 'One per line'}
            onChange={(e) => setItemsDraft(e.target.value)}
            onBlur={() => { const items = itemsFromText(itemsDraft, m.type); if (JSON.stringify(items) !== JSON.stringify(m.items)) set({ ...m, items }, `Motion ${m.type === 'bars' ? 'bars' : 'items'}`); }} />
        </div>
      )}
      {(m.type === 'bars') && <>{field('prefix', 'Before', 12)}{field('suffix', 'After', 12)}</>}
      {error && <p className="err" role="alert" data-testid="motion-error">{error} Your text is still in the box; fix it and click away.</p>}
      <div className="field"><label htmlFor="mo-accent">Colors</label>
        <input id="mo-accent" type="color" value={m.accent} aria-label="Accent color" onChange={(e) => set({ ...m, accent: e.target.value }, 'Motion accent')} />
        <input type="color" value={m.color} aria-label="Text color" onChange={(e) => set({ ...m, color: e.target.value }, 'Motion text color')} />
      </div>
      <div className="field"><label htmlFor="mo-panel">Behind it</label>
        <select id="mo-panel" value={m.panel} data-testid="motion-panel-style" onChange={(e) => set({ ...m, panel: e.target.value as MotionSpec['panel'] }, 'Motion background')}>
          <option value="card">A dark card</option><option value="solid">A solid background</option><option value="none">Nothing (over the video)</option>
        </select>
      </div>
      <div className="field"><label htmlFor="mo-scale">Size</label>
        <input id="mo-scale" type="range" min={0.4} max={2.5} step={0.05} value={m.scale} onChange={(e) => set({ ...m, scale: Number(e.target.value) }, 'Motion size')} />
        <span className="unit">{m.scale.toFixed(2)}x</span>
      </div>
    </div>
  );
}

registerEditPanel({ id: 'motion', label: 'Motion', component: MotionPanel, order: 27 });
registerEditExtensions({ motion: (clip) => <MotionFields key={clip.id} clip={clip} /> });
registerCommands([{ id: 'edit.motion', title: 'Add a motion graphic', group: 'Edit', description: 'Animated stat, list, title, bar chart or flow from text', run: () => { useShell.getState().setWorkspace('edit'); setEdit({ panel: 'motion' }); } }]);
(globalThis as Record<string, unknown>).__directorMotion = { add: addMotion, fromText: motionFromText, ideas: motionIdeas };
