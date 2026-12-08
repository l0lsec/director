import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { assert, vitest, fixture, groundTruth, launchApp } from '../lib.mjs';
import { launchStudio, directorProject, requestLog, libCall } from '../swipe-lib.mjs';

// Assistant conversations are saved per project after every reply and come back when Director opens again.
const usage = { input_tokens: 900, output_tokens: 120, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
const step = (content, stop_reason = 'tool_use') => ({ model: 'claude-opus-5-5', stop_reason, content, usage });
const SIGNATURE = 'S'.repeat(512);
const FIRST_RUN = [
  // Chat 1, message 1: a read, then the answer (with a thinking block that has to survive a restart verbatim).
  step([{ type: 'thinking', thinking: 'Check the state.', signature: SIGNATURE }, { type: 'tool_use', id: 'toolu_s1', name: 'get_state', input: {} }]),
  step([{ type: 'text', text: 'Your project has a voice track and one camera clip.' }], 'end_turn'),
  // Chat 2, message 1.
  step([{ type: 'text', text: 'Second chat answer.' }], 'end_turn'),
  // Chat 1 again, message 2: it becomes the most recently used chat.
  step([{ type: 'text', text: 'It runs 26.8 s.' }], 'end_turn'),
];
const SECOND_RUN = [step([{ type: 'text', text: 'Still here, with everything we said.' }], 'end_turn')];

const ask = async (win, text, expect) => {
  await win.fill('[data-testid="assistant-input"]', text);
  await win.keyboard.press('Enter');
  await win.waitForFunction((t) => document.querySelector('[data-testid="assistant-panel"]')?.dataset.busy === '0'
    && [...document.querySelectorAll('[data-testid="assistant-log"] .asst-msg.assistant')].some((e) => e.textContent.includes(t)), expect, { timeout: 30_000 });
  await win.waitForFunction(() => !!globalThis.__directorAssistant.state().chatId, null, { timeout: 10_000 });
};
const lines = (win) => win.evaluate(() => [...document.querySelectorAll('[data-testid="assistant-log"] > li')].map((li) => `${li.dataset.kind ?? 'tool'}:${li.textContent}`));
const state = (win) => win.evaluate(() => globalThis.__directorAssistant.state());
const openAssistant = async (win) => {
  await win.evaluate(() => document.activeElement?.blur());
  await win.keyboard.press('Meta+j');
  await win.waitForSelector('[data-testid="assistant-panel"]', { timeout: 10_000 });
};

export default async function () {
  const unit = vitest(['packages/library/test/chats.test.ts'], { min: 6 });
  const first = await launchStudio({ replay: { assistant: FIRST_RUN }, tab: 'edit' });
  let { app, win } = first;
  const { userData, projects, work, log } = first;
  let dir;
  try {
    await win.evaluate(() => window.director.invoke('agent:setMode', { mode: 'auto' }));
    await directorProject(win, groundTruth(), fixture);
    dir = (await win.evaluate(() => globalThis.__directorProject().dir));
    await openAssistant(win);

    // Chat 1 is saved after its first reply.
    await ask(win, 'What is in this project?', 'voice track');
    const s1 = await state(win);
    assert(s1.projectDir === dir && s1.chats.length === 1 && s1.chats[0].id === s1.chatId && s1.chats[0].title === 'What is in this project?' && s1.chats[0].turns === 1, `after chat 1: ${JSON.stringify(s1.chats)}`);
    const chat1 = s1.chatId;

    // New chat: chat 1 stays saved; chat 2 is saved after its reply.
    await win.click('[data-testid="assistant-new"]');
    assert((await state(win)).messages === 0, 'New chat kept the old conversation on screen');
    await ask(win, 'A second question', 'Second chat answer');
    const s2 = await state(win);
    assert(s2.chats.length === 2 && s2.chatId !== chat1 && s2.chats[0].id === s2.chatId, `after chat 2: ${JSON.stringify(s2.chats.map((c) => c.title))}`);
    const chat2 = s2.chatId;

    // The list shows both, newest first; the open one is marked.
    await win.click('[data-testid="assistant-chats-toggle"]');
    await win.waitForSelector('[data-testid="assistant-chats"]');
    const rows = await win.evaluate(() => [...document.querySelectorAll('.asst-chat')].map((li) => ({ id: li.dataset.chat, current: li.dataset.current, text: li.textContent })));
    assert(rows.length === 2 && rows[0].id === chat2 && rows[0].current === '1' && rows[1].id === chat1 && /What is in this project\?/.test(rows[1].text) && /1 message/.test(rows[1].text), `chat rows ${JSON.stringify(rows)}`);

    // Delete chat 2 from the list: the open chat clears, and Undo brings it back.
    await win.click(`.asst-chat[data-chat="${chat2}"] [data-testid="assistant-chat-delete"]`);
    await win.waitForFunction((id) => !globalThis.__directorAssistant.state().chats.some((c) => c.id === id), chat2);
    const afterDelete = await state(win);
    assert(afterDelete.chatId === null && afterDelete.messages === 0, 'deleting the open chat left it on screen');
    const toast = await win.waitForSelector('.toast:has-text("Deleted the chat")', { timeout: 5_000 });
    await (await toast.$('button:has-text("Undo")')).click();
    await win.waitForFunction((id) => globalThis.__directorAssistant.state().chatId === id, chat2, { timeout: 5_000 });
    assert((await state(win)).chats.length === 2, 'Undo did not restore the chat');

    // Open chat 1 from the list and keep talking in it; it becomes the most recent.
    await win.click('[data-testid="assistant-chats-toggle"]');
    await win.click(`.asst-chat[data-chat="${chat1}"] [data-testid="assistant-chat-open"]`);
    await win.waitForFunction((id) => globalThis.__directorAssistant.state().chatId === id, chat1);
    assert((await lines(win))[0] === 'user:What is in this project?', 'chat 1 did not open');
    await ask(win, 'And how long is it?', '26.8 s');
    const s3 = await state(win);
    assert(s3.chatId === chat1 && s3.chats[0].id === chat1 && s3.chats[0].turns === 2, `chat 1 not most recent: ${JSON.stringify(s3.chats)}`);
    const before = await lines(win);
    await app.close();

    // Director opens again: the project comes back, and so does its last chat, exactly as it was.
    const replay2 = join(work, 'replay-2.json');
    writeFileSync(replay2, JSON.stringify({ assistant: SECOND_RUN }));
    app = await launchApp({ env: { DIRECTOR_USER_DATA: userData, DIRECTOR_PROJECTS_DIR: projects, DIRECTOR_CLAUDE_LOG: log, DIRECTOR_SHOW: '1', DIRECTOR_MCP_PORT: '0', DIRECTOR_CLAUDE_REPLAY: replay2 } });
    win = await app.firstWindow();
    await win.waitForSelector('[data-testid="tab-edit"]');
    await win.click('[data-testid="tab-edit"]');
    await win.waitForFunction((d) => globalThis.__directorProject?.().dir === d, dir, { timeout: 20_000 });
    await openAssistant(win);
    await win.waitForFunction((id) => globalThis.__directorAssistant.state().chatId === id, chat1, { timeout: 10_000 });
    const after = await lines(win);
    assert(JSON.stringify(after) === JSON.stringify(before), `restored chat differs:\n${JSON.stringify(before)}\n${JSON.stringify(after)}`);
    const s4 = await state(win);
    assert(s4.chats.length === 2 && Math.abs(s4.costUsd - s3.costUsd) < 1e-9, `after restart: ${s4.chats.length} chats, cost ${s4.costUsd} vs ${s3.costUsd}`);

    // The next message carries the whole saved conversation to Claude, the thinking signature unchanged.
    await ask(win, 'Are you still there?', 'Still here');
    const reqs = requestLog(log).filter((r) => r.task === 'assistant');
    const last = reqs.at(-1).request.messages;
    const userTexts = last.filter((m) => m.role === 'user').flatMap((m) => (typeof m.content === 'string' ? [m.content] : m.content.filter((b) => b.type === 'text').map((b) => b.text)));
    assert(userTexts.some((t) => t.includes('What is in this project?')) && userTexts.some((t) => t.includes('And how long is it?')) && userTexts.at(-1).includes('Are you still there?') && !userTexts.some((t) => t.includes('A second question')), `sent conversation: ${JSON.stringify(userTexts)}`);
    const thinking = last.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).find((b) => b.type === 'thinking');
    assert(thinking?.signature === SIGNATURE, 'the thinking block was not sent back verbatim after the restart');
    const saved = await libCall(win, 'chats.list', dir);
    assert(saved[0].id === chat1 && saved[0].turns === 3, `saved after restart: ${JSON.stringify(saved)}`);

    // Another project has its own (empty) chats; going back shows this project's chat again.
    await win.evaluate(() => window.director.invoke('agent:setMode', { mode: 'auto' }));
    const created = await win.evaluate(() => globalThis.__directorAgent.run('create_project', { name: 'Other project' }));
    assert(created.ok, `create_project: ${JSON.stringify(created)}`);
    await win.waitForFunction((d) => { const s = globalThis.__directorAssistant.state(); return s.projectDir && s.projectDir !== d && s.messages === 0 && s.chats.length === 0; }, dir, { timeout: 10_000 });
    const reopened = await win.evaluate((d) => globalThis.__directorAgent.run('open_project', { project: d }), dir);
    assert(reopened.ok, `open_project: ${JSON.stringify(reopened)}`);
    await win.waitForFunction((id) => globalThis.__directorAssistant.state().chatId === id, chat1, { timeout: 10_000 });
    return `${unit}; app: each chat saved after its reply (2 chats, newest first, open one marked), delete with Undo, reopening an older chat and continuing it; after quitting and relaunching, the project's last chat came back line for line (${after.length} lines) with its cost, and the next request carried it to Claude with the thinking signature verbatim; another project starts empty and switching back restores the chat`;
  } finally {
    await app.close().catch(() => undefined);
  }
}
