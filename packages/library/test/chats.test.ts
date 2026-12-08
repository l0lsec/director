import { describe, it, expect, beforeEach } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Library, LibraryError, chatTitle, CHAT_MAX_CHARS } from '../src';

let clock = 0;
const now = () => new Date(Date.UTC(2026, 11, 1) + (clock++) * 1000).toISOString();
let dir: string;
let lib: Library;
beforeEach(() => { clock = 0; dir = mkdtempSync(join(tmpdir(), 'director-chats-')); lib = new Library(join(dir, 'library.sqlite'), now); });

const SIG = 'Q'.repeat(300);
const turn = (text: string, reply: string) => ({
  messages: [
    { role: 'user', content: [{ type: 'text', text }] },
    { role: 'assistant', content: [{ type: 'thinking', thinking: 'Plan.', signature: SIG }, { type: 'text', text: reply }] },
  ],
  items: [{ id: 'u1', kind: 'user', text }, { id: 't1', kind: 'tool', tool: 'get_state', text: 'Checked', status: 'done' }, { id: 'a1', kind: 'assistant', text: reply }],
});

describe('chats (saved Assistant conversations)', () => {
  it('saves a chat per project and gives it back exactly, thinking signatures included', () => {
    const t = turn('Remove the long pauses', 'Removed 12 pauses.');
    const s = lib.chats.save('/p/one', { title: 'Remove the long pauses', ...t, costUsd: 0.12 });
    expect(s).toMatchObject({ projectDir: '/p/one', title: 'Remove the long pauses', costUsd: 0.12, turns: 1 });
    const back = lib.chats.get(s.id)!;
    expect(back.messages).toEqual(t.messages);
    expect(back.items).toEqual(t.items);
    expect((back.messages[1] as { content: Array<{ signature?: string }> }).content[0]!.signature).toBe(SIG);
    expect(lib.chats.list('/p/two')).toEqual([]);
    expect(lib.chats.latest('/p/two')).toBeNull();
  });

  it('updates in place, lists the most recently used first, and reopens the latest', () => {
    const a = lib.chats.save('/p', { title: 'First', ...turn('First', 'ok') });
    const b = lib.chats.save('/p', { title: 'Second', ...turn('Second', 'ok') });
    expect(lib.chats.list('/p').map((c) => c.title)).toEqual(['Second', 'First']);
    expect(lib.chats.latest('/p')!.id).toBe(b.id);
    const more = turn('First', 'ok');
    more.items.push({ id: 'u2', kind: 'user', text: 'And again' }, { id: 'a2', kind: 'assistant', text: 'Done' } as never);
    const a2 = lib.chats.save('/p', { title: 'First', ...more, costUsd: 0.3 }, a.id);
    expect(a2.id).toBe(a.id);
    expect(a2.turns).toBe(2);
    expect(lib.chats.list('/p').map((c) => c.title)).toEqual(['First', 'Second']);
    expect(lib.chats.latest('/p')!.costUsd).toBe(0.3);
  });

  it('deletes and restores, and refuses to save into a deleted chat or another project', () => {
    const a = lib.chats.save('/p', { title: 'Keep', ...turn('Keep', 'ok') });
    expect(lib.chats.remove(a.id)).toBe(true);
    expect(lib.chats.remove(a.id)).toBe(false);
    expect(lib.chats.list('/p')).toEqual([]);
    expect(lib.chats.get(a.id)).toBeNull();
    expect(() => lib.chats.save('/p', { title: 'x', messages: [], items: [] }, a.id)).toThrow('That chat was deleted');
    expect(lib.chats.restore(a.id)).toBe(true);
    expect(lib.chats.list('/p').map((c) => c.id)).toEqual([a.id]);
    expect(() => lib.chats.save('/other', { title: 'x', messages: [], items: [] }, a.id)).toThrow('another project');
  });

  it('refuses bad input and chats too long to save, with plain messages', () => {
    expect(() => lib.chats.save('', { title: 'x', messages: [], items: [] })).toThrow('belongs to a project');
    expect(() => lib.chats.save('/p', { title: 'x', messages: 'no' as never, items: [] })).toThrow('as lists');
    const huge = [{ role: 'user', content: 'x'.repeat(CHAT_MAX_CHARS) }];
    try { lib.chats.save('/p', { title: 'x', messages: huge, items: [] }); expect.unreachable(); } catch (e) {
      expect(e).toBeInstanceOf(LibraryError);
      expect((e as LibraryError).code).toBe('TOO_LARGE');
      expect((e as Error).message).toBe('This chat is too long to save. Start a new chat to keep saving.');
    }
    expect(lib.chats.list('/p')).toEqual([]);
  });

  it('titles a chat from the first message: one line, cut at a word', () => {
    expect(chatTitle('  Add bold\n captions  ')).toBe('Add bold captions');
    expect(chatTitle('')).toBe('Chat');
    const long = 'Tighten the section from twelve minutes to fifteen minutes and add a title over the hook with the brand colours';
    const t = chatTitle(long);
    expect(t.endsWith('...')).toBe(true);
    expect(t.length).toBeLessThanOrEqual(83);
    expect(long.startsWith(t.slice(0, -3))).toBe(true);
    expect(t.slice(0, -3).endsWith(' ')).toBe(false);
  });

  it('upgrades a version 2 library (0.1.4) in place, keeping its posts', () => {
    const path = join(dir, 'library.sqlite');
    const b = lib.brands.create('Main');
    lib.posts.add(b.id, { title: 'Kept' });
    lib.close();
    const raw = new DatabaseSync(path);
    raw.exec('DROP TABLE chats; PRAGMA user_version = 2;');
    raw.close();
    const again = new Library(path, now);
    expect(again.db.version).toBe(3);
    expect(again.posts.list(b.id).map((p) => p.title)).toEqual(['Kept']);
    expect(again.chats.save('/p', { title: 'New', messages: [], items: [] }).title).toBe('New');
    again.close();
  });
});
