// Plain-language errors (law 15): what happened and what to do next, never a raw exception, exit code or stderr.
// Errors reach the renderer from the IPC bridge as Error objects with a `code` (see main/ipc/dispatch.ts), from the
// engine as OpError (also with a code), or as plain strings (media import results).
import { useShell } from './store';

type Coded = { code?: string; message?: string };

const GENERIC = 'Something went wrong inside Director. Try again, and restart the app if it keeps happening.';

/** Claude errors whose message is already written for people (packages/ai ClaudeError and main/claude). */
const PLAIN_CODES = new Set(['CLAUDE_NO_KEY', 'CLAUDE_AUTH', 'CLAUDE_NETWORK', 'CLAUDE_RATE_LIMIT', 'CLAUDE_OVERLOADED', 'CLAUDE_TRUNCATED', 'CLAUDE_CANCELLED', 'CLAUDE_REFUSAL', 'NO_MODEL', 'PRIVACY', 'NOT_ANALYZED', 'INVALID']);

const BY_CODE: Record<string, string> = {
  CLAUDE_API: 'Claude had a problem on its side. Try again in a minute.',
  CLAUDE_INVALID_OUTPUT: 'Claude answered in a form Director could not read. Try again.',
  SIDECAR_MISSING: 'A tool that comes with Director is missing. Reinstall Director, then try again.',
  TIMEOUT: 'It took too long and was stopped. Try again, or try a shorter clip.',
  CANCELLED: 'It was cancelled before it finished.',
  MISSING: 'The file is no longer where it was. Find it again with Relink in Media, then try again.',
  OUTSIDE_ROOTS: 'That folder is not open in Files. Open it with Open folder first.',
  NOT_A_FOLDER: 'That is a file, not a folder. Pick a folder instead.',
};

/** What the raw text says, in plain words, for the causes people can act on. */
function fromText(raw: string): string | null {
  if (/ENOSPC|No space left/i.test(raw)) return 'The disk is full. Free some space, then try again.';
  if (/EACCES|EPERM|Operation not permitted|Permission denied/i.test(raw)) return 'macOS did not let Director open that file. Allow access in System Settings > Privacy & Security > Files and Folders, then try again.';
  if (/ENOENT|No such file|does not exist|Cannot read (?!propert)/i.test(raw)) return 'Director could not find it there. It may have been moved or renamed, or be on a disk that is not connected.';
  if (/Invalid data found|moov atom not found|could not find codec|Unsupported codec|Invalid argument/i.test(raw)) return 'Director could not read this file. Check that it plays in QuickTime; if it does not, export it again from where it came from.';
  if (/playhead must be inside the clip/i.test(raw)) return 'Move the playhead inside the clip, then try again.';
  return null;
}

/** A message reads as written for people when it is one short sentence without code, paths or tool output. */
function looksPlain(m: string): boolean {
  return m.length > 0 && m.length <= 160 && !/\n|exit \d|stderr|Error:|Exception|\bat \w+ \(|[{}[\]]|\/Users\/|\/private\/|\b[a-z]+:[a-z]+\b|undefined|null|NaN|\bE[A-Z]{3,}\b/.test(m);
}

const sentence = (s: string) => { const t = s.trim().replace(/\s+/g, ' '); const u = t.charAt(0).toUpperCase() + t.slice(1); return /[.!?]$/.test(u) ? u : `${u}.`; };

/** The cause and the next step for an error, in plain words. */
export function plainReason(err: unknown): string {
  const e = (typeof err === 'string' ? { message: err } : (err ?? {})) as Coded;
  const raw = String(e.message ?? '');
  if (e.code && PLAIN_CODES.has(e.code) && raw) return sentence(raw);
  const text = fromText(raw);
  if (text) return text;
  if (e.code && BY_CODE[e.code]) return BY_CODE[e.code]!;
  if (e.code === 'JOB_FAILED') return 'The video tool stopped on this file. Check that the file plays in QuickTime, then try again.';
  return looksPlain(raw) ? sentence(raw) : GENERIC;
}

/** "<What> did not work. <cause and next step>" */
export function plainError(err: unknown, what: string): string {
  return `${what} did not work. ${plainReason(err)}`;
}

/** Show a failure as a toast with a Retry button when the action can be repeated. Logs the raw error for debugging. */
export function reportError(err: unknown, what: string, retry?: () => unknown): void {
  console.warn(`[${what}]`, err);
  useShell.getState().toast(plainError(err, what), 'error', retry ? { action: { label: 'Retry', run: retry } } : undefined);
}
