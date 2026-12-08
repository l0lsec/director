import { useEffect, useState } from 'react';
import { BASE_SCORE, CAPTION_STYLES, MOMENT_LENGTHS, DEFAULT_CAPTIONS, timelineWords, type Moment } from '@director/analysis';
import { EXPORT_PRESETS, timelineDuration } from '@director/engine';
import { invoke } from '../../../shell/bridge';
import { useProject } from '../../project/store';
import { useExports } from '../../export/queue';
import { registerEditPanel } from '../panels';
import { speechMedia } from '../transcript/transcripts';
import { openSettings } from '../../settings/SettingsModal';
import {
  useShorts, findShortMoments, makeChosenShorts, openShort, openSource, trashShort, restoreShort, playMoment, resetShorts, setKeep, setTitle, clock,
  type LengthKey, type Picker, type MadeEntry,
} from './shorts';
import { Results } from './Results';
import './shorts.css';

const COUNTS = [3, 5, 8, 10];

/** The score and what it is made of (law: every number used to calculate something opens its parts). */
function ScoreBreakdown({ m }: { m: Moment }) {
  const [open, setOpen] = useState(false);
  const sum = BASE_SCORE + m.parts.reduce((n, p) => n + p.points, 0);
  return (
    <div className="shorts-score">
      <button className="mini chip" aria-expanded={open} onClick={() => setOpen(!open)} data-testid="moment-score" title="What this score is made of">Score {m.score}</button>
      {open && (
        <div className="shorts-why" data-testid="moment-why">
          {m.reason && <p className="shorts-reason">Claude: {m.reason}</p>}
          <table>
            <tbody>
              <tr><td>Starting point</td><td className="pts">{BASE_SCORE}</td></tr>
              {m.parts.map((p, i) => <tr key={i}><td>{p.label}</td><td className={`pts ${p.points < 0 ? 'neg' : 'pos'}`}>{p.points > 0 ? `+${p.points}` : p.points}</td></tr>)}
              <tr className="total"><td>Score{sum !== m.score ? ` (${sum}, kept between 0 and 100)` : ''}</td><td className="pts">{m.score}</td></tr>
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function MomentCard({ m, rank, disabled }: { m: Moment; rank: number; disabled: boolean }) {
  const keep = useShorts((s) => s.keep.includes(m.id));
  const title = useShorts((s) => s.titles[m.id] ?? m.title);
  return (
    <div className={`shorts-card${keep ? ' on' : ''}`} data-testid="moment" data-moment={m.id}>
      <div className="row shorts-card-head">
        <label className="row shorts-keep"><input type="checkbox" checked={keep} disabled={disabled} onChange={(e) => setKeep(m.id, e.target.checked)} aria-label={`Make moment ${rank} into a short`} /> <strong>{rank}</strong></label>
        <input type="text" className="shorts-title" value={title} disabled={disabled} maxLength={120} onChange={(e) => setTitle(m.id, e.target.value)} aria-label={`Title of moment ${rank}`} data-testid="moment-title" />
      </div>
      <div className="row shorts-meta">
        <span className="shorts-time" data-testid="moment-time">{clock(m.start)} to {clock(m.end)} · {Math.round(m.durationSec)} s</span>
        <span style={{ flex: 1 }} />
        <button className="mini" onClick={() => playMoment(m)} disabled={disabled} aria-label={`Play moment ${rank}`}>Play</button>
        <ScoreBreakdown m={m} />
      </div>
      <p className="shorts-hook">"{m.hook}"</p>
      <details className="shorts-words"><summary>All {m.text.split(/\s+/).length} words</summary><p>{m.text}</p></details>
    </div>
  );
}

function ExportStatus({ id }: { id?: string }) {
  const job = useExports((s) => (id ? s.jobs.find((j) => j.id === id) : undefined));
  if (!job) return null;
  if (job.status === 'done') return <button className="mini" onClick={() => void invoke('shell:reveal', { path: job.path })}>Show export in Finder</button>;
  if (job.status === 'error') return <span className="err">Export did not work: {job.error}</span>;
  if (job.status === 'cancelled') return <span className="hint">Export cancelled</span>;
  if (job.status === 'queued') return <span className="hint">Export waiting its turn</span>;
  return <span className="hint">Exporting {Math.round(job.progress * 100)}%</span>;
}

function MadeRow({ m, first, current }: { m: MadeEntry; first: boolean; current: boolean }) {
  const r = m.report;
  const [busy, setBusy] = useState(false);
  const act = (f: () => Promise<void>) => { setBusy(true); void f().finally(() => setBusy(false)); };
  return (
    <div className={`shorts-made${m.trashed ? ' trashed' : ''}`} data-testid="made-short" data-dir={m.dir}>
      <strong className="shorts-made-name">{r.name}</strong>
      {m.trashed
        ? <div className="row"><span className="hint">Moved to the Trash.</span><button className="mini" disabled={busy} onClick={() => act(() => restoreShort(m.dir))} data-testid="restore-short">Undo</button></div>
        : <>
            <span className="hint">{(r.durationUs / 1e6).toFixed(1)} s after {(r.removedUs / 1e6).toFixed(1)} s of pauses and fillers were cut · {r.captions} captions · {r.speakerLayouts ? `cuts to whoever is talking (${r.closeShots} close, ${r.stackedShots} stacked)` : r.reframed ? 'follows your face' : r.centered ? 'centred (no face found)' : 'framed as it was'}{r.speakerShotsDropped ? ' · speaker layout left out (it was framed for the wide video)' : ''}</span>
            {m.exportJobId && <div className="row"><ExportStatus id={m.exportJobId} /></div>}
            <div className="row">
              {current ? <span className="hint">Open now</span> : <button className={first ? 'primary' : ''} disabled={busy} onClick={() => act(() => openShort(m.dir))} data-testid="open-short">{first ? 'Open the first short' : 'Open'}</button>}
              <span style={{ flex: 1 }} />
              {!current && <button className="mini quiet" disabled={busy} onClick={() => act(() => trashShort(m.dir))} data-testid="trash-short">Move to Trash</button>}
            </div>
          </>}
    </div>
  );
}

export function ShortsPanel() {
  const doc = useProject((s) => s.doc);
  const dir = useProject((s) => s.dir);
  const revision = useProject((s) => s.revision);
  const st = useShorts();
  const [hasKey, setHasKey] = useState<boolean | null>(null);
  const [count, setCount] = useState(5);
  const [length, setLength] = useState<LengthKey>('medium');
  const [picker, setPicker] = useState<Picker | null>(null);
  const [captionStyle, setCaptionStyle] = useState<string>(DEFAULT_CAPTIONS.styleId);
  const [hookTitle, setHookTitle] = useState(true);
  const [reframe, setReframe] = useState(true);
  const [speakers, setSpeakers] = useState(true);
  const [exportPreset, setExportPreset] = useState('');
  useEffect(() => {
    void invoke('claude:status', {}).then((s) => setHasKey(s.hasKey)).catch(() => setHasKey(false));
    void invoke('settings:get', { key: 'captions.style' }).then((v) => { if (typeof v === 'string') setCaptionStyle(v); });
  }, []);
  const chosenPicker: Picker = picker ?? (hasKey ? 'claude' : 'local');

  if (!doc) return <div className="empty">Open a project to make shorts from it.</div>;
  const isSource = !st.sourceId || doc.id === st.sourceId;
  const busy = st.phase === 'transcribing' || st.phase === 'finding' || st.phase === 'making';
  const canFind = speechMedia(doc).length > 0 || timelineWords(doc).length > 0;
  const kept = st.moments.filter((m) => st.keep.includes(m.id)).length;
  const stale = st.phase === 'review' && isSource && revision !== st.sourceRevision;

  const find = () => void findShortMoments({ count, length, picker: chosenPicker }).catch(() => undefined);
  const make = () => void makeChosenShorts({ captionStyle, hookTitle, reframe, speakers, exportPreset: exportPreset || undefined }).catch(() => undefined);

  return (
    <div className="shorts col scroll" data-testid="shorts-panel" data-phase={st.phase}>
      <p className="hint" style={{ margin: 0 }}>Find the moments in this recording that stand on their own, then make each one a vertical, captioned short. This project does not change.</p>

      {!isSource && st.sourceName && st.phase !== 'done' && (
        <div className="row shorts-note"><span style={{ flex: 1 }}>These moments are from "{st.sourceName}".</span><button className="mini" onClick={() => void openSource()}>Open it again</button></div>
      )}

      {(st.phase === 'idle' || st.phase === 'transcribing' || st.phase === 'finding') && (
        <div className="col">
          <div className="field"><label htmlFor="shorts-count">How many</label>
            <select id="shorts-count" value={count} disabled={busy} onChange={(e) => setCount(Number(e.target.value))}>{COUNTS.map((n) => <option key={n} value={n}>Up to {n}</option>)}</select>
          </div>
          <div className="field"><label htmlFor="shorts-length">Length</label>
            <select id="shorts-length" value={length} disabled={busy} onChange={(e) => setLength(e.target.value as LengthKey)}>{Object.entries(MOMENT_LENGTHS).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}</select>
          </div>
          <div className="field"><label htmlFor="shorts-picker">Picked by</label>
            <select id="shorts-picker" value={chosenPicker} disabled={busy} onChange={(e) => setPicker(e.target.value as Picker)} data-testid="shorts-picker">
              <option value="claude" disabled={!hasKey}>Claude (best picks)</option>
              <option value="local">This Mac (free, private)</option>
            </select>
          </div>
          <p className="hint" style={{ margin: 0 }}>
            {chosenPicker === 'claude' ? 'Claude reads the transcript text only, never the video.' : 'Scores each stretch for a strong first line, a complete ending and pace, on this Mac.'}
            {hasKey === false && <> Claude picks need an API key. <button className="mini linkish" onClick={openSettings}>Add one in Settings</button></>}
          </p>
          <button className="primary" disabled={busy || !canFind} onClick={find} data-testid="find-moments">
            {st.phase === 'transcribing' ? 'Transcribing the speech...' : st.phase === 'finding' ? (chosenPicker === 'claude' ? 'Claude is reading the transcript...' : 'Finding moments...') : 'Find moments'}
          </button>
          {!canFind && <p className="hint" data-testid="shorts-why">Add a long recording with speech to the timeline first.</p>}
          {canFind && st.phase === 'idle' && <p className="hint" style={{ margin: 0 }}>{clock(timelineDuration(doc))} on the timeline.</p>}
        </div>
      )}

      {st.error && (
        <div className="err row" role="alert" data-testid="shorts-error">
          <span style={{ flex: 1 }}>{st.error.text}</span>
          <button className="mini" disabled={busy} onClick={st.error.settings ? openSettings : st.error.retry === 'find' ? find : make}>{st.error.settings ? 'Open Settings' : 'Try again'}</button>
        </div>
      )}

      {(st.phase === 'review' || st.phase === 'making') && (
        <div className="col" data-testid="moments">
          <div className="row">
            <strong style={{ flex: 1 }}>{st.moments.length ? `${st.moments.length} moment${st.moments.length === 1 ? '' : 's'} found` : 'No moment stands on its own at this length'}</strong>
            <button className="mini" disabled={busy} onClick={resetShorts} data-testid="find-again">Find again</button>
          </div>
          <span className="hint">{st.pickedBy === 'claude' ? `Picked by Claude ($${st.costUsd.toFixed(4)}), best first.` : 'Picked on this Mac, best first.'} Untick any you do not want; edit the titles.</span>
          {!st.moments.length && <p className="hint">Try a longer or shorter length, or Claude picks.</p>}
          {stale && <p className="hint shorts-note">The project changed since these were found. Times still point at the same places unless you cut before them; find again to be sure.</p>}
          {st.dropped.length > 0 && (
            <details className="shorts-dropped"><summary>{st.dropped.length} of Claude's picks were left out</summary><ul>{st.dropped.map((d) => <li key={d.index}>Pick {d.index + 1}: {d.reason}</li>)}</ul></details>
          )}
          {st.moments.map((m, i) => <MomentCard key={m.id} m={m} rank={i + 1} disabled={busy} />)}
          {st.moments.length > 0 && (
            <>
              <details className="shorts-options">
                <summary>Options: {CAPTION_STYLES.find((c) => c.id === captionStyle)?.label ?? captionStyle} captions{hookTitle ? ', title' : ''}{reframe ? (speakers ? ', face tracking, cut to who talks' : ', face tracking') : ''}{exportPreset ? `, export ${EXPORT_PRESETS[exportPreset]?.label}` : ''}</summary>
                <div className="field"><label htmlFor="shorts-captions">Captions</label>
                  <select id="shorts-captions" value={captionStyle} disabled={busy} onChange={(e) => setCaptionStyle(e.target.value)}>{CAPTION_STYLES.map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}</select>
                </div>
                <label className="row"><input type="checkbox" checked={hookTitle} disabled={busy} onChange={(e) => setHookTitle(e.target.checked)} /> Show the title for the first 3 seconds</label>
                <label className="row"><input type="checkbox" checked={reframe} disabled={busy} onChange={(e) => setReframe(e.target.checked)} /> Keep the speaker in frame (face tracking)</label>
                <label className="row" title={reframe ? 'With two or more people on camera, cut to whoever is talking and stack everyone in quick back-and-forths' : 'Needs face tracking'}><input type="checkbox" checked={reframe && speakers} disabled={busy || !reframe} data-testid="shorts-speakers" onChange={(e) => setSpeakers(e.target.checked)} /> Two or more people: cut to whoever is talking</label>
                <div className="field"><label htmlFor="shorts-export">Export</label>
                  <select id="shorts-export" value={exportPreset} disabled={busy} onChange={(e) => setExportPreset(e.target.value)} data-testid="shorts-export">
                    <option value="">Not yet (open and export later)</option>
                    {Object.entries(EXPORT_PRESETS).filter(([, p]) => p.height > p.width).map(([k, p]) => <option key={k} value={k}>Each one as {p.label}</option>)}
                  </select>
                </div>
              </details>
              {st.progress && (
                <div className="col" data-testid="shorts-progress">
                  <progress max={st.progress.total} value={st.progress.done} aria-label="Shorts made" />
                  <span className="hint">{st.progress.label}</span>
                </div>
              )}
              <button className="primary" disabled={busy || !kept || !isSource} onClick={make} data-testid="make-shorts">
                {st.phase === 'making' ? `Making ${kept} short${kept === 1 ? '' : 's'}...` : kept ? `Make ${kept} short${kept === 1 ? '' : 's'}` : 'Make shorts'}
              </button>
              {!kept && <p className="hint">Tick at least one moment to make it a short.</p>}
            </>
          )}
        </div>
      )}

      {st.phase === 'done' && (
        <div className="col" data-testid="shorts-done">
          <strong>{st.made.filter((m) => !m.trashed).length} short{st.made.filter((m) => !m.trashed).length === 1 ? '' : 's'} ready</strong>
          <span className="hint">Saved as new projects in Director Projects, each vertical with captions. Open one to fine-tune and export it{st.made.some((m) => m.exportJobId) ? '; the exports run in the Export queue' : ''}.</span>
          {st.made.map((m, i) => <MadeRow key={m.dir} m={m} first={i === 0 && !st.made.some((x) => x.dir === dir)} current={m.dir === dir} />)}
          <div className="row">
            {!isSource && <button onClick={() => void openSource()}>Back to "{st.sourceName}"</button>}
            {isSource && <button onClick={() => useShorts.setState({ phase: 'review' })} data-testid="make-more">Pick more moments</button>}
          </div>
        </div>
      )}
      <Results />
    </div>
  );
}

registerEditPanel({ id: 'shorts', label: 'Shorts', component: ShortsPanel, order: 45 });
