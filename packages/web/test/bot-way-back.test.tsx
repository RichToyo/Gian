// "Open in Bot" and back (v0.8.5): the bot's page says which conversation it was
// opened from, and leads there as it was left. The whole app over a made-up Host.
import { act, screen, waitFor, within } from '@testing-library/react';
import { $getSelection, $isRangeSelection, $isTextNode, $getRoot, $isElementNode, type LexicalEditor } from 'lexical';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { BotView } from '../src/bots/bots-client.js';
import { clearScopeMemory, readPane, writePane } from '../src/conversations/scope-memory.js';
import { __resetBotWorkersForTest, botWorker, setBotWorker } from '../src/botsv8/bot-worker.js';
import { __resetFeedback } from '../src/feedback.js';
import { typeInlineComposer } from './inline-composer-test-utils.js';
import { getMockWebSockets } from './setup.js';
import { bootApp, here, rail, resetApp, searchRow, type AppOptions, type User } from './window-app.js';

const bot = (id: string, name: string) => ({
  id, name, role: '', icon: 'inbox', color: 'rust', style: 'plain', taskId: `t-${id}`, sessionId: `${id}-session`, agentId: 'cc', modelId: null, model: null, effort: null,
  approvalMode: 'ask', agentPlan: 'none', workspaceId: null, unmanaged: false, tools: null, permissions: null, usage: { tokens: 0, costUsd: 0 },
  pausedAt: null, deletedAt: null, activity: 'idle', unseenMessages: 0, activeWorkers: 0, openAsks: 0, openWorkItems: 0,
}) as unknown as BotView;
const bots = [bot('inbox', 'Inbox'), bot('review', 'Review')];
const boot = (sessions?: AppOptions['sessions']) => bootApp({ sessions, answer: url => (url.split('?')[0] === '/api/pa/bots' ? { bots, agents: [{ id: 'cc', name: 'Claude Code' }], enabled: true } : undefined) });

const back = () => screen.queryByTestId('bot-back');
const box = (name: RegExp) => screen.findByRole('textbox', { name });
const channel = async (user: User, id: string) => user.click(await screen.findByTestId(`channel:${id}`));
/** "Open in Bot" on a bot's name in #Build: Review's. */
async function viaProfile(user: User) {
  await user.click((await screen.findAllByRole('button', { name: 'Review' })).find(button => button.matches('.cv-author'))!);
  await user.click(await screen.findByTestId('bot-profile-open-in-bot'));
}
const arrow = (user: User, key: 'BracketLeft' | 'BracketRight') => user.keyboard(`{Meta>}[${key}]{/Meta}`);
const editorOf = (element: HTMLElement) => (element as HTMLElement & { __lexicalEditor?: LexicalEditor }).__lexicalEditor!;
function putCaret(element: HTMLElement, offset: number) {
  act(() => editorOf(element).update(() => {
    const paragraph = $getRoot().getFirstChild(), text = $isElementNode(paragraph) ? paragraph.getFirstChild() : null;
    if ($isTextNode(text)) text.select(offset, offset);
  }, { discrete: true }));
}
const caretIn = (element: HTMLElement) => editorOf(element).getEditorState().read(() => { const at = $getSelection(); return $isRangeSelection(at) ? at.anchor.offset : null; });

beforeEach(() => { localStorage.clear(); localStorage.setItem('gian.gettingStarted.hidden', '1'); });
afterEach(() => { resetApp(); clearScopeMemory(); __resetFeedback(); __resetBotWorkersForTest(); });

describe('the way back', () => {
  it('says which conversation it was, and leads there; Forward leads to the bot again', async () => {
    const { user } = await boot();
    await channel(user, 'build');
    await viaProfile(user);
    expect(here()).toEqual(['bots', ['bot:review'], 'bot:review']);
    expect(back()).toHaveAccessibleName('Back to #Build');
    // First in the page's head, before the face and the name.
    const head = back()!.closest('.content-head')!;
    expect(head.querySelector('button, h2')).toBe(back());
    await user.click(back()!);
    expect(here()).toEqual(['im', ['conversation:build'], 'conversation:build']);
    await arrow(user, 'BracketRight');
    await waitFor(() => expect(here()[2]).toBe('bot:review'));
    expect(back()).toHaveAccessibleName('Back to #Build');
    await arrow(user, 'BracketLeft');
    await waitFor(() => expect(here()[2]).toBe('conversation:build'));
    // It went back; the tab in Bots has no way back any more.
    await rail(user, 'bots');
    expect([here()[2], back()]).toEqual(['bot:review', null]);
  });

  it('a DM comes back with what was written, and the caret where it was', async () => {
    const { user } = await boot();
    await channel(user, 'inbox-dm');
    typeInlineComposer(await box(/Message/), 'half a sentence');
    putCaret(await box(/Message/), 4);
    await user.click(await screen.findByTestId('head-open-in-bot'));
    expect(back()).toHaveAccessibleName('Back to Inbox');
    await user.click(back()!);
    const again = await box(/Message/);
    expect(again).toHaveTextContent('half a sentence');
    await waitFor(() => expect(again).toHaveFocus());
    expect(caretIn(again)).toBe(4);
  });

  it('the caret comes back too when a face or a menu was opened on the way', async () => {
    const { user } = await boot();
    await channel(user, 'build');
    typeInlineComposer(await box(/Message/), 'half a sentence');
    putCaret(await box(/Message/), 4);
    await viaProfile(user);
    await user.click(back()!);
    await waitFor(async () => expect(await box(/Message/)).toHaveFocus());
    expect(caretIn(await box(/Message/))).toBe(4);
    // The members beside it have a field of their own.
    await user.click(await screen.findByTestId('members-toggle'));
    expect(await screen.findByTestId('members-search')).toHaveFocus();
    await user.click(await box(/Message/));
    await viaProfile(user);
    await user.click(back()!);
    await waitFor(async () => expect(await box(/Message/)).toHaveFocus());
    expect(screen.getByTestId('members-search')).toBeVisible();
    await user.click(await screen.findByTestId('channel:inbox-dm'));
    (await box(/Message/)).focus();
    await user.click(await screen.findByTestId('head-title-menu'));
    await user.click(await screen.findByTestId('head-menu-open-in-bot'));
    await user.click(back()!);
    await waitFor(async () => expect(await box(/Message/)).toHaveFocus());
  });

  it('did you not write there, the caret goes nowhere; from the keyboard it goes to the box', async () => {
    const { user } = await boot();
    await channel(user, 'inbox-dm');
    await user.click(await screen.findByTestId('post-update').catch(() => screen.getByTestId('host-conversations-sidebar')));
    (document.activeElement as HTMLElement | null)?.blur();
    await user.click(await screen.findByTestId('head-open-in-bot'));
    await user.click(back()!);
    expect(await box(/Message/)).not.toHaveFocus();
    await user.click(await screen.findByTestId('head-open-in-bot'));
    act(() => back()!.focus());
    await user.keyboard('{Enter}');
    expect(here()[2]).toBe('conversation:inbox-dm');
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('textbox', { name: /Message/ })));
  });

  it('a thread is open again, and so is what else was at the right', async () => {
    const { user } = await boot();
    await channel(user, 'build');
    await user.click((await screen.findAllByTestId(/^thread-link-/))[0]!);
    const open = readPane('build');
    expect(open?.kind).toBe('thread');
    await viaProfile(user);
    await user.click(back()!);
    expect([here()[2], readPane('build')]).toEqual(['conversation:build', open]);
    expect(await screen.findByTestId('thread-pane')).toBeVisible();
  });

  it('stays with the page’s tabs, its Workers and a look elsewhere; opened again from its row, it goes', async () => {
    const { user } = await boot();
    await channel(user, 'build');
    await viaProfile(user);
    await user.click(await screen.findByTestId('bot-side-tab-task'));
    expect(back()).toHaveAccessibleName('Back to #Build');
    act(() => setBotWorker('review', 'alpha'));
    expect([botWorker('review'), back()?.textContent]).toEqual(['alpha', 'Back to #Build']);
    act(() => setBotWorker('review', null));
    // Its own row, while it is in front: nothing happens.
    const row = (id: string) => within(screen.getByTestId(`bots8-bot:${id}`)).getAllByRole('button')[0]!;
    await user.click(row('review'));
    expect(back()).toHaveAccessibleName('Back to #Build');
    await rail(user, 'files');
    await rail(user, 'bots');
    expect(back()).toHaveAccessibleName('Back to #Build');
    // Another bot has none, and coming from there the first has none either.
    await user.click(row('inbox'));
    await waitFor(() => expect(here()[2]).toBe('bot:inbox'));
    expect(back()).toBeNull();
    await user.click(row('review'));
    await waitFor(() => expect(here()[2]).toBe('bot:review'));
    expect(back()).toBeNull();
  });

  it('a session in between, and the search, take it away too', async () => {
    const { user } = await boot();
    await channel(user, 'build');
    await viaProfile(user);
    await user.click(await searchRow(user, 'Session beta'));
    await waitFor(() => expect(here()[2]).toBe('chat:beta'));
    await user.click(within(screen.getByTestId('bots8-bot:review')).getAllByRole('button')[0]!);
    await waitFor(() => expect(here()[2]).toBe('bot:review'));
    expect(back()).toBeNull();
  });

  it('is always the last conversation', async () => {
    const { user } = await boot();
    await channel(user, 'build');
    await viaProfile(user);
    await rail(user, 'im');
    await channel(user, 'inbox-dm');
    await user.click(await screen.findByTestId('head-open-in-bot'));
    expect(back()).toHaveAccessibleName('Back to Inbox');
    await user.click(back()!);
    expect(here()[2]).toBe('conversation:inbox-dm');
  });

  it('is gone with its conversation', async () => {
    const { user } = await boot();
    await channel(user, 'build');
    await viaProfile(user);
    expect(back()).toHaveAccessibleName('Back to #Build');
    act(() => getMockWebSockets()[0]!.fakeMessage({ type: 'channels.changed', version: 1, channelId: 'build', epoch: 'epoch-1', revision: 99, reason: 'revoked' }));
    await waitFor(() => expect(back()).toBeNull());
    expect(here()[2]).toBe('bot:review');
  });

  it('a bot opened by itself has none', async () => {
    const { user } = await boot();
    await rail(user, 'bots');
    await user.click(within(await screen.findByTestId('bots8-bot:inbox')).getAllByRole('button')[0]!);
    await waitFor(() => expect(here()[2]).toBe('bot:inbox'));
    expect(back()).toBeNull();
  });
});

describe('a Worker’s first line', () => {
  /** Inbox's own session and a Worker it started. */
  const sessions = [{ id: 'inbox-session', name: 'Inbox' }, { id: 'tidy', name: 'Tidy the list', created_by_session_id: 'inbox-session' }];
  const origin = () => screen.findByTestId('worker-origin');
  const openInBot = async () => within(await origin()).getByRole('button', { name: 'Open in Bot' });

  it('leads from its tab to the page of the bot that started it, and ⌘[ back', async () => {
    const { user } = await boot(sessions);
    await rail(user, 'bots');
    await user.click(await searchRow(user, 'Tidy the list'));
    await waitFor(() => expect(here()[2]).toBe('chat:tidy'));
    expect(await origin()).toHaveTextContent('Inbox');
    await user.click(await openInBot());
    await waitFor(() => expect(here()).toEqual(['bots', ['chat:tidy', 'bot:inbox'], 'bot:inbox']));
    // It came from a session, not from a conversation of IM.
    expect(back()).toBeNull();
    await arrow(user, 'BracketLeft');
    await waitFor(() => expect(here()[2]).toBe('chat:tidy'));
  });

  it('beside the DM it leads there with the DM’s way back', async () => {
    const { user } = await boot(sessions);
    await channel(user, 'inbox-dm');
    act(() => writePane('inbox-dm', { kind: 'worker', sessionId: 'tidy', title: 'Tidy the list' }));
    await user.click(await searchRow(user, '#?Build'));
    await waitFor(() => expect(here()[2]).toBe('conversation:build'));
    await channel(user, 'inbox-dm');
    await user.click(await openInBot());
    await waitFor(() => expect(here()[2]).toBe('bot:inbox'));
    expect(back()).toHaveAccessibleName('Back to Inbox');
    await user.click(back()!);
    expect([here()[2], readPane('inbox-dm')?.kind]).toEqual(['conversation:inbox-dm', 'worker']);
  });

  it('beside that very page there is nowhere to lead', async () => {
    const { user } = await boot(sessions);
    await rail(user, 'bots');
    await user.click(within(await screen.findByTestId('bots8-bot:inbox')).getAllByRole('button')[0]!);
    await waitFor(() => expect(here()[2]).toBe('bot:inbox'));
    act(() => setBotWorker('inbox', 'tidy'));
    expect(await origin()).toHaveTextContent('Inbox');
    expect(within(await origin()).queryByRole('button')).toBeNull();
  });
});
