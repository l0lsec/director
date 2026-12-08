import { LibraryDb, LibraryError, json, type Row } from '../db';

/** One saved Assistant conversation: what was sent to Claude (`messages`) and what the chat showed (`items`). */
export interface Chat {
  id: string;
  projectDir: string;
  title: string;
  messages: unknown[];
  items: unknown[];
  costUsd: number;
  created: string;
  updated: string;
}

/** A chat in a list, without its contents. */
export type ChatSummary = Omit<Chat, 'messages' | 'items'> & { turns: number };

export interface ChatInput { title: string; messages: unknown[]; items: unknown[]; costUsd?: number }

/** A saved chat is at most this many characters of JSON (a long session with many tool results is about 1 MB). */
export const CHAT_MAX_CHARS = 8_000_000;

/** Turns a person's first message into a chat title: one line, at most 80 characters, cut at a word. */
export function chatTitle(text: string): string {
  const t = text.replace(/\s+/g, ' ').trim();
  if (!t) return 'Chat';
  if (t.length <= 80) return t;
  const cut = t.slice(0, 80);
  const sp = cut.lastIndexOf(' ');
  return `${(sp > 40 ? cut.slice(0, sp) : cut).trim()}...`;
}

/** Assistant conversations, kept per project so they come back when the project opens again. */
export class Chats {
  private lib: LibraryDb;
  constructor(lib: LibraryDb) { this.lib = lib; }

  private summary(r: Row): ChatSummary {
    return { id: String(r.id), projectDir: String(r.project_dir), title: String(r.title), costUsd: Number(r.cost_usd ?? 0), created: String(r.created), updated: String(r.updated), turns: Number(r.turns ?? 0) };
  }

  /** The project's chats, most recently used first. `turns` counts the person's messages. */
  list(projectDir: string): ChatSummary[] {
    return this.lib.all(
      `SELECT id, project_dir, title, cost_usd, created, updated,
         (SELECT COUNT(*) FROM json_each(chats.items) WHERE json_extract(json_each.value, '$.kind') = 'user') AS turns
       FROM chats WHERE project_dir = ? AND deleted_at IS NULL ORDER BY updated DESC, id DESC`, projectDir,
    ).map((r) => this.summary(r));
  }

  get(id: string): Chat | null {
    const r = this.lib.get('SELECT * FROM chats WHERE id = ? AND deleted_at IS NULL', id);
    if (!r) return null;
    return { id: String(r.id), projectDir: String(r.project_dir), title: String(r.title), messages: json<unknown[]>(r.messages, []), items: json<unknown[]>(r.items, []), costUsd: Number(r.cost_usd ?? 0), created: String(r.created), updated: String(r.updated) };
  }

  /** The chat the project was last using, so it can be reopened. */
  latest(projectDir: string): Chat | null {
    const r = this.lib.get('SELECT id FROM chats WHERE project_dir = ? AND deleted_at IS NULL ORDER BY updated DESC, id DESC LIMIT 1', projectDir);
    return r ? this.get(String(r.id)) : null;
  }

  /** Create (no id) or replace a chat's contents. Returns the saved chat's summary. */
  save(projectDir: string, input: ChatInput, id?: string): ChatSummary {
    if (typeof projectDir !== 'string' || !projectDir) throw new LibraryError('A chat belongs to a project.', 'INVALID');
    if (!Array.isArray(input?.messages) || !Array.isArray(input?.items)) throw new LibraryError('A chat needs its messages and items as lists.', 'INVALID');
    const messages = JSON.stringify(input.messages), items = JSON.stringify(input.items);
    if (messages.length + items.length > CHAT_MAX_CHARS) throw new LibraryError('This chat is too long to save. Start a new chat to keep saving.', 'TOO_LARGE');
    const title = chatTitle(String(input.title ?? '')).slice(0, 200);
    const cost = Number.isFinite(input.costUsd) ? Math.max(0, Number(input.costUsd)) : 0;
    const at = this.lib.stamp();
    if (id) {
      const changed = this.lib.run('UPDATE chats SET title = ?, messages = ?, items = ?, cost_usd = ?, updated = ? WHERE id = ? AND project_dir = ? AND deleted_at IS NULL', title, messages, items, cost, at, id, projectDir).changes;
      if (!changed) throw new LibraryError('That chat was deleted or belongs to another project.', 'NOT_FOUND');
    } else {
      id = this.lib.id('chat');
      this.lib.run('INSERT INTO chats (id, project_dir, title, messages, items, cost_usd, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', id, projectDir, title, messages, items, cost, at, at);
    }
    return this.list(projectDir).find((c) => c.id === id)!;
  }

  remove(id: string): boolean { return this.lib.run('UPDATE chats SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL', this.lib.stamp(), id).changes > 0; }
  restore(id: string): boolean { return this.lib.run('UPDATE chats SET deleted_at = NULL WHERE id = ?', id).changes > 0; }
}
