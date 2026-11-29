import { useShell } from './store';

export function Toasts() {
  const toasts = useShell((s) => s.toasts);
  const dismiss = useShell((s) => s.dismiss);
  if (!toasts.length) return null;
  return (
    <div style={{ position: 'fixed', right: 16, bottom: 16, display: 'grid', gap: 8, zIndex: 60, maxWidth: 420 }} role="status" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} className="toast" data-tone={t.tone} style={{ position: 'static', borderColor: t.tone === 'error' ? 'var(--danger)' : t.tone === 'ok' ? 'var(--ok)' : 'var(--line)' }}>
          <span className="toast-text" onClick={() => dismiss(t.id)}>{t.text}</span>
          {t.action && <button className="toast-action" onClick={() => { dismiss(t.id); void t.action!.run(); }}>{t.action.label}</button>}
          <button className="toast-close" aria-label="Dismiss" title="Dismiss" onClick={() => dismiss(t.id)}>×</button>
        </div>
      ))}
    </div>
  );
}
