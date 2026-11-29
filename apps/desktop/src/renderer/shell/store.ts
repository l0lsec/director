import { create } from 'zustand';
import type { WorkspaceId } from './workspaces';

export interface ToastAction { label: string; run: () => unknown }
interface Toast { id: number; text: string; tone?: 'ok' | 'error' | 'info'; action?: ToastAction }

interface ShellState {
  workspace: WorkspaceId;
  projectName: string | null;
  /** First-run onboarding is open (null until known): nothing should ask for camera or microphone behind it. */
  onboarding: boolean | null;
  toasts: Toast[];
  setWorkspace: (w: WorkspaceId) => void;
  setProjectName: (n: string | null) => void;
  /** Errors and toasts with an action (Retry, Undo) stay longer, so there is time to read them and act. */
  toast: (text: string, tone?: Toast['tone'], opts?: { action?: ToastAction }) => void;
  dismiss: (id: number) => void;
}

let nextToast = 1;
export const useShell = create<ShellState>((set) => ({
  workspace: 'record',
  projectName: null,
  onboarding: null,
  toasts: [],
  setWorkspace: (workspace) => set({ workspace }),
  setProjectName: (projectName) => set({ projectName }),
  toast: (text, tone = 'info', opts) => {
    const id = nextToast++;
    set((s) => ({ toasts: [...s.toasts, { id, text, tone, ...(opts?.action ? { action: opts.action } : {}) }] }));
    setTimeout(() => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })), tone === 'error' || opts?.action ? 8000 : 4000);
  },
  dismiss: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),
}));
