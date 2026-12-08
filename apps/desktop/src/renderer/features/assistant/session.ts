import { create } from 'zustand';
import { runTurn, stepText, type AssistantMessage, type ToolOutcome, type TurnEvent } from '@director/ai/assistant/index';
import { tools } from '@director/agent';
import type { ChatSummary } from '@director/library';
import { invoke, onEvent } from '../../shell/bridge';
import { lib } from '../../shell/library';
import { useShell } from '../../shell/store';
import { plainReason } from '../../shell/errors';
import { useAgent } from '../agent/store';
import { useProject } from '../project/store';

/** What the chat shows. The API conversation (`messages`) is kept separately and sent as is. */
export interface ChatItem {
  id: string;
  kind: 'user' | 'assistant' | 'tool' | 'note' | 'error';
  text: string;
  tool?: string;
  status?: 'running' | 'done' | 'applied' | 'rejected' | 'error';
}

interface AssistantState {
  messages: AssistantMessage[];
  items: ChatItem[];
  busy: boolean;
  /** Text Claude is writing right now (streamed), before its step completes. */
  streaming: string;
  costUsd: number;
  draft: string;
  focusTick: number;
  /** The saved chat on screen (null until its first reply is saved), the project it belongs to, and that project's chats. */
  chatId: string | null;
  projectDir: string | null;
  chats: ChatSummary[];
  /** The list of earlier chats is showing instead of the conversation. */
  showChats: boolean;
  /** Why the last save failed, shown once; cleared by the next good save. */
  saveError: string | null;
}

export const CLIENT = 'Assistant';
/** Tool titles are written for agents; a few read better addressed to the person. */
const CHAT_TITLES: Record<string, string> = { get_state: 'Checked the playhead and selection', get_started: 'Got oriented in the project' };
export const useAssistant = create<AssistantState>(() => ({
  messages: [], items: [], busy: false, streaming: '', costUsd: 0, draft: '', focusTick: 0, chatId: null, projectDir: null, chats: [], showChats: false, saveError: null,
}));

let controller: AbortController | null = null;
let stepId: string | null = null;
let n = 0;
const uid = (p: string) => `${p}_${Date.now().toString(36)}${(n++).toString(36)}`;
const push = (item: ChatItem) => useAssistant.setState((s) => ({ items: [...s.items, item] }));
const patch = (id: string, p: Partial<ChatItem>) => useAssistant.setState((s) => ({ items: s.items.map((x) => (x.id === id ? { ...x, ...p } : x)) }));

onEvent('assistant:text', ({ requestId, delta }) => { if (requestId === stepId) useAssistant.setState((s) => ({ streaming: s.streaming + delta })); });


function outcomeLine(o: ToolOutcome, title: string): { text: string; status: ChatItem['status'] } {
  if (!o.ok) return { text: `${title}: ${o.error.message}`, status: 'error' };
  const d = (o.data ?? {}) as { applied?: boolean; rejected?: boolean; dryRun?: boolean; summary?: unknown; message?: unknown };
  const summary = typeof d.summary === 'string' ? d.summary : '';
  if (d.rejected) return { text: `You rejected: ${summary || title}`, status: 'rejected' };
  if (d.applied === true) return { text: summary || title, status: 'applied' };
  if (d.dryRun) return { text: `Previewed: ${summary || title}`, status: 'done' };
  return { text: title, status: 'done' };
}

const STOPS: Record<string, string> = {
  max_steps: 'Paused after many steps to check in. Say "continue" to keep going.',
  truncated: 'The reply was cut off at the output limit. Say "continue" to pick up from there.',
  cancelled: 'Stopped. Changes already made stay in the project (each one is undoable).',
};

/** Send one message and let Claude work until it answers. */
export async function send(text: string): Promise<void> {
  const t = text.trim();
  if (!t || useAssistant.getState().busy) return;
  controller = new AbortController();
  const signal = controller.signal;
  const turnDir = useAssistant.getState().projectDir;
  useAssistant.setState({ busy: true, streaming: '', draft: '', showChats: false });
  push({ id: uid('u'), kind: 'user', text: t });
  const titles = new Map<string, string>();
  const onEventLocal = (e: TurnEvent) => {
    if (e.type === 'step') {
      const said = stepText(e.content);
      useAssistant.setState({ streaming: '' });
      if (said) push({ id: uid('a'), kind: 'assistant', text: said });
      return;
    }
    if (e.status === 'running') {
      const title = CHAT_TITLES[e.name] ?? tools().get(e.name)?.title ?? e.name;
      titles.set(e.id, title);
      push({ id: e.id, kind: 'tool', tool: e.name, text: title, status: 'running' });
    } else {
      const line = outcomeLine(e.outcome, titles.get(e.id) ?? e.name);
      patch(e.id, line);
    }
  };
  const { runAgentCall } = await import('../agent/host');
  const r = await runTurn({
    messages: useAssistant.getState().messages,
    text: t,
    signal,
    onEvent: onEventLocal,
    send: async (messages) => {
      stepId = uid('step');
      useAssistant.setState({ streaming: '' });
      try { return await invoke('assistant:step', { messages, requestId: stepId }); } finally { stepId = null; }
    },
    runTool: (name, input) => runAgentCall(CLIENT, name, input),
  });
  controller = null;
  useAssistant.setState((s) => ({ messages: r.messages, streaming: '', costUsd: s.costUsd + r.costUsd }));
  if (r.redacted) push({ id: uid('n'), kind: 'note', text: 'File paths and file names in your message were left out: they never leave this Mac.' });
  if (r.stop === 'error') push({ id: uid('e'), kind: 'error', text: r.error?.message ?? 'Something went wrong.', ...(r.error?.code ? { tool: r.error.code } : {}) });
  else if (r.stop === 'refusal') push({ id: uid('e'), kind: 'error', text: r.explanation ?? 'Claude declined this request.' });
  else if (STOPS[r.stop]) push({ id: uid('n'), kind: 'note', text: STOPS[r.stop]! });
  // Saved before the chat is free again, so nothing can clear it first.
  await persist(turnDir);
  useAssistant.setState({ busy: false });
  // The project changed while Claude was working: show that project's chat now.
  const dir = useProject.getState().dir;
  if (dir !== useAssistant.getState().projectDir) await showProject(dir);
}

/** Save the chat on screen to its project, after each reply. A failure is said once in the chat and never loses it. */
async function persist(dir: string | null): Promise<void> {
  const s = useAssistant.getState();
  if (!dir || dir !== s.projectDir || !s.messages.length) return;
  const first = s.items.find((i) => i.kind === 'user')?.text ?? 'Chat';
  try {
    const saved = await lib('chats.save', dir, { title: first, messages: s.messages, items: s.items, costUsd: s.costUsd }, s.chatId ?? undefined);
    const chats = await lib('chats.list', dir);
    if (useAssistant.getState().projectDir === dir) useAssistant.setState({ chatId: saved.id, chats, saveError: null });
  } catch (e) {
    const why = `This chat could not be saved. ${plainReason(e)}`;
    if (useAssistant.getState().saveError !== why) push({ id: uid('e'), kind: 'error', text: why });
    useAssistant.setState({ saveError: why });
  }
}

/** A chat as saved: a step still marked running when it was saved did not finish. */
function restoreItems(items: unknown[]): ChatItem[] {
  return (items as ChatItem[]).filter((i) => i && typeof i.text === 'string').map((i) => (i.status === 'running' ? { ...i, status: 'error' as const } : i));
}

const EMPTY = { messages: [] as AssistantMessage[], items: [] as ChatItem[], streaming: '', costUsd: 0, chatId: null, saveError: null };

/** Show the project's last chat (or an empty one), with its list of chats. Waits while Claude is working. */
export async function showProject(dir: string | null): Promise<void> {
  if (useAssistant.getState().busy) return;
  if (!dir) { useAssistant.setState({ ...EMPTY, projectDir: null, chats: [], showChats: false }); return; }
  useAssistant.setState({ ...EMPTY, projectDir: dir, showChats: false });
  try {
    const [chats, latest] = await Promise.all([lib('chats.list', dir), lib('chats.latest', dir)]);
    if (useAssistant.getState().projectDir !== dir || useAssistant.getState().busy) return;
    useAssistant.setState({ chats, ...(latest ? { chatId: latest.id, messages: latest.messages as AssistantMessage[], items: restoreItems(latest.items), costUsd: latest.costUsd } : {}) });
  } catch (e) {
    useAssistant.setState({ items: [{ id: uid('e'), kind: 'error', text: `Earlier chats could not be read. ${plainReason(e)}` }] });
  }
}

/** Open one of the project's earlier chats. */
export async function openChat(id: string): Promise<void> {
  const s = useAssistant.getState();
  if (s.busy) return;
  if (id === s.chatId) { useAssistant.setState({ showChats: false }); return; }
  try {
    const c = await lib('chats.get', id);
    if (!c) { useShell.getState().toast('That chat was deleted.', 'info'); await refreshChats(); return; }
    useAssistant.setState({ chatId: c.id, messages: c.messages as AssistantMessage[], items: restoreItems(c.items), costUsd: c.costUsd, streaming: '', showChats: false, saveError: null });
  } catch (e) {
    useShell.getState().toast(`That chat could not be opened. ${plainReason(e)}`, 'error');
  }
}

async function refreshChats(): Promise<void> {
  const dir = useAssistant.getState().projectDir;
  if (!dir) return;
  const chats = await lib('chats.list', dir).catch(() => useAssistant.getState().chats);
  if (useAssistant.getState().projectDir === dir) useAssistant.setState({ chats });
}

/** Delete a chat, with Undo. Deleting the open chat starts a new one. */
export async function deleteChat(id: string): Promise<void> {
  const s = useAssistant.getState();
  if (s.busy) return;
  const title = s.chats.find((c) => c.id === id)?.title ?? 'Chat';
  const wasOpen = id === s.chatId;
  try { await lib('chats.remove', id); } catch (e) { useShell.getState().toast(`That chat could not be deleted. ${plainReason(e)}`, 'error'); return; }
  if (wasOpen) useAssistant.setState({ ...EMPTY });
  await refreshChats();
  useShell.getState().toast(`Deleted the chat "${title}".`, 'info', {
    action: { label: 'Undo', run: async () => { await lib('chats.restore', id); await refreshChats(); if (wasOpen && !useAssistant.getState().messages.length) await openChat(id); } },
  });
}

export function stop(): void {
  if (!controller) return;
  controller.abort();
  // A change waiting for approval is answered as rejected, so the assistant stops now rather than after a decision.
  for (const q of useAgent.getState().queue) if (q.client === CLIENT) q.resolve({ ok: false, reason: 'The person stopped the assistant. Nothing changed.' });
  if (stepId) void invoke('assistant:cancel', { requestId: stepId }).catch(() => undefined);
}

/** Start a new chat. The one on screen is already saved and stays in the list. */
export function newChat(): void {
  if (useAssistant.getState().busy) return;
  useAssistant.setState({ ...EMPTY, showChats: false });
}

// Each project has its own chats: opening a project (at launch too) brings back its last one.
useProject.subscribe((p, prev) => { if (p.dir !== prev.dir) void showProject(p.dir); });
void showProject(useProject.getState().dir);

(globalThis as Record<string, unknown>).__directorAssistant = {
  send,
  stop,
  newChat,
  openChat,
  deleteChat,
  showProject,
  state: () => { const s = useAssistant.getState(); return { busy: s.busy, items: s.items, messages: s.messages.length, costUsd: s.costUsd, chatId: s.chatId, projectDir: s.projectDir, chats: s.chats, saveError: s.saveError }; },
};
