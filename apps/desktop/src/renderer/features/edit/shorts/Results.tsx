import { useEffect, useState } from 'react';
import { describeEffect, type AudienceEffect } from '@director/analysis';
import type { Post } from '@director/library';
import { useBrand } from '../../../shell/library';
import { useResults, loadResults, saveResults, removePost, parseResults } from './posts';

const fmt = (n: number | null) => (n == null ? '' : n.toLocaleString('en-US'));
const PLATFORMS: Array<[string, string]> = [['', 'Where?'], ['instagram', 'Instagram'], ['tiktok', 'TikTok'], ['youtube', 'YouTube'], ['x', 'X'], ['other', 'Other']];

/** One learned effect; it opens the posts behind it (law: every number used in a calculation opens what it is made of). */
function Effect({ e }: { e: AudienceEffect }) {
  const [open, setOpen] = useState(false);
  return (
    <li className="results-effect" data-testid="audience-effect">
      <button className="results-effect-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span>{describeEffect(e)}</span>
        <span className={`pts ${e.points < 0 ? 'neg' : 'pos'}`}>{e.points > 0 ? `+${e.points}` : e.points} pts</span>
      </button>
      {open && (
        <table className="results-evidence" data-testid="audience-evidence">
          <tbody>
            {e.withPosts.map((p) => <tr key={`w${p.id}`}><td>With: {p.title}</td><td className="pts">{fmt(p.views)} views</td></tr>)}
            {e.withoutPosts.map((p) => <tr key={`o${p.id}`} className="without"><td>Without: {p.title}</td><td className="pts">{fmt(p.views)} views</td></tr>)}
          </tbody>
        </table>
      )}
    </li>
  );
}

function PostRow({ p }: { p: Post }) {
  const initial = { views: fmt(p.views), likes: fmt(p.likes), watchPct: p.watchPct == null ? '' : String(p.watchPct), platform: p.platform ?? '' };
  const [v, setV] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { setV(initial); setError(null); }, [p.id, p.updated]);
  const dirty = JSON.stringify(v) !== JSON.stringify(initial);
  const save = async () => {
    const parsed = parseResults(v);
    if (!parsed.ok) { setError(parsed.error); return; }
    setBusy(true);
    const problem = await saveResults(p.id, parsed.values);
    setBusy(false);
    setError(problem);
  };
  const field = (k: 'views' | 'likes' | 'watchPct', label: string, ph: string) => (
    <label className="results-field"><span>{label}</span>
      <input type="text" inputMode="decimal" value={v[k]} placeholder={ph} disabled={busy} data-testid={`post-${k}`} aria-label={`${label} for ${p.title}`}
        onChange={(e) => setV({ ...v, [k]: e.target.value })} onKeyDown={(e) => { if (e.key === 'Enter' && dirty) void save(); }} />
    </label>
  );
  return (
    <div className={`results-post${p.logged ? ' logged' : ''}`} data-testid="post-row" data-post={p.id}>
      <div className="row"><strong className="results-title">{p.title}</strong><span className="hint">{p.durationUs ? `${Math.round(p.durationUs / 1e6)} s · ` : ''}made {p.created.slice(0, 10)}</span></div>
      <div className="row results-fields">
        {field('views', 'Views', '12.4k')}
        {field('watchPct', 'Watched %', '45')}
        {field('likes', 'Likes', '830')}
        <label className="results-field"><span>On</span>
          <select value={v.platform} disabled={busy} aria-label={`Where ${p.title} was posted`} onChange={(e) => setV({ ...v, platform: e.target.value })}>{PLATFORMS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>
        </label>
      </div>
      {error && <p className="err" role="alert" data-testid="post-error">{error} What you typed is still there.</p>}
      <div className="row">
        <button disabled={busy || !dirty} onClick={() => void save()} data-testid="post-save" title={dirty ? 'Save these numbers' : 'Type the numbers from the post first'}>{busy ? 'Saving' : p.logged ? 'Update' : 'Save results'}</button>
        <span style={{ flex: 1 }} />
        <button className="mini quiet" disabled={busy} onClick={() => void removePost(p.id)} data-testid="post-remove">Remove</button>
      </div>
    </div>
  );
}

/** The Results section of the Shorts panel: log how posted shorts did, and see what Director learned from it. */
export function Results() {
  const { posts, model, loaded, error } = useResults();
  const brand = useBrand((s) => s.activeId);
  const version = useBrand((s) => s.version);
  const [all, setAll] = useState(false);
  // Opens by itself while some shorts still need their numbers; after that it stays as the person left it.
  const [open, setOpen] = useState<boolean | null>(null);
  useEffect(() => { void loadResults(); }, [brand, version]);
  if (!loaded) return null;
  const logged = posts.filter((p) => p.logged).length;
  const shown = all ? posts : posts.slice(0, 6);
  return (
    <details className="shorts-results" data-testid="shorts-results" open={open ?? (posts.length > 0 && logged < posts.length)} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>Results: {posts.length ? `${posts.length} short${posts.length === 1 ? '' : 's'} made, ${logged} with numbers` : 'none yet'}</summary>
      {error && <p className="err" role="alert">{error}</p>}
      <div className="results-model" data-testid="audience">
        {model?.ready
          ? <>
              <strong>What your audience watched</strong>
              <span className="hint">From {model.posts} posted shorts (typical {fmt(model.typicalViews)} views). New moments get these as a "Your audience" part of their score; open one to see the posts behind it.</span>
              {model.effects.length ? <ul className="results-effects">{model.effects.map((e) => <Effect key={e.trait} e={e} />)}</ul> : <span className="hint">No clear pattern yet: your shorts did about the same whatever their opening or length.</span>}
            </>
          : <span className="hint" data-testid="audience-needed">{posts.length ? `Type in the views of ${model!.needed - model!.posts} more posted short${model!.needed - model!.posts === 1 ? '' : 's'} and Director starts ranking new moments by what your audience watched.` : 'Shorts you make appear here. After posting them, type in their views and Director learns what your audience watches.'}</span>}
      </div>
      {shown.map((p) => <PostRow key={p.id} p={p} />)}
      {posts.length > shown.length && <button className="mini" onClick={() => setAll(true)}>Show all {posts.length}</button>}
    </details>
  );
}
