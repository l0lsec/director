// Lane header icons: the speaker, eye and padlock every editor uses for mute, hide and lock (Jakob's law).
// Each shows its current state: a crossed speaker when muted, a crossed eye when hidden, a closed lock when locked.
const S = { width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const, 'aria-hidden': true };

export function SpeakerIcon({ off }: { off: boolean }) {
  return (
    <svg {...S}>
      <path d="M2.5 6h2.5l3.5-3v10l-3.5-3h-2.5z" />
      {off ? <path d="M11 6l3 4M14 6l-3 4" /> : <path d="M11 5.5a3.5 3.5 0 0 1 0 5M12.8 3.8a6 6 0 0 1 0 8.4" />}
    </svg>
  );
}

export function EyeIcon({ off }: { off: boolean }) {
  return (
    <svg {...S}>
      <path d="M1.5 8s2.4-4.5 6.5-4.5S14.5 8 14.5 8s-2.4 4.5-6.5 4.5S1.5 8 1.5 8z" />
      <circle cx="8" cy="8" r="2" />
      {off && <path d="M2.5 13.5l11-11" />}
    </svg>
  );
}

export function LockIcon({ on }: { on: boolean }) {
  return (
    <svg {...S}>
      <rect x="3.5" y="7" width="9" height="6.5" rx="1.2" />
      <path d={on ? 'M5.5 7V5a2.5 2.5 0 0 1 5 0v2' : 'M5.5 7V5a2.5 2.5 0 0 1 4.9-.7'} />
    </svg>
  );
}
