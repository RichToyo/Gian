// A bot that is deleted keeps its conversation, and the Host calls that one
// "Inbox (deleted)" from then on. The list and an open tab say so at once, also
// when all the Host says is that the bot changed: with an app that Slack kept,
// nothing about the conversation itself is announced (v0.8.6, a real Host's way).
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { getMockWebSockets } from './setup.js';
import { fixtureHost } from './fixtures/conversation-host.js';
import { bootApp, resetApp } from './window-app.js';

const bot = (id: string, name: string) => ({
  id, name, instructions: '', agentId: 'claude', modelId: null, effort: null, createdAt: 1, sessionId: null, workspaceId: null, taskId: null,
  conversationError: null, homeWorkspaceId: null, pausedAt: null, deletedAt: null, activity: 'idle', unseenMessages: 0, activeWorkers: 0,
  openAsks: 0, openWorkItems: 0, color: 'green', icon: null,
});
const changed = (id: string) => act(() => getMockWebSockets()[0]!.fakeMessage({ type: 'pa:changed', bot_id: id }));

beforeEach(() => { localStorage.clear(); localStorage.setItem('gian.gettingStarted.hidden', '1'); });
afterEach(() => { cleanup(); resetApp(); });

it('says at once that the bot of a conversation is deleted, in the list and on its tab', async () => {
  const deleted = new Set<string>();
  const directory = await (await fixtureHost().fn('/api/pa/channels')).json() as { items: Array<{ title: string; members: Array<{ id: string; name: string }> }> };
  const named = (one: { id: string; name: string }) => (deleted.has(one.id) ? { ...one, name: `${one.name} (deleted)` } : one);
  const { user, requests } = await bootApp({ answer: url => {
    if (url === '/api/pa/bots') return { bots: [bot('inbox', 'Inbox'), bot('review', 'Review')].filter(one => !deleted.has(one.id)), agents: [], enabled: true };
    if (url === '/api/pa/channels?notifications=1') return { ...directory, items: directory.items.map(entry => ({ ...entry, title: entry.title === 'Inbox' && deleted.has('inbox') ? 'Inbox (deleted)' : entry.title, members: entry.members.map(named) })) };
    return undefined;
  } });
  const list = () => within(screen.getByTestId('conversation-sidebar'));
  const tabs = () => screen.getByTestId('window-tabs').textContent;
  const reads = () => requests.filter(({ call }) => call === 'GET /api/pa/channels?notifications=1').length;
  await user.click(await list().findByRole('button', { name: /^Inbox/ }));
  await waitFor(() => expect(tabs()).toContain('Inbox'));

  // A bot that only changed is no reason to read them again.
  const pause = () => act(async () => { await new Promise(done => { setTimeout(done, 60); }); });
  await pause();
  const before = reads();
  changed('inbox');
  await pause();
  expect(reads()).toBe(before);

  deleted.add('inbox');
  changed('inbox');
  expect(await list().findByText('Inbox (deleted)')).toBeInTheDocument();
  await waitFor(() => expect(tabs()).toContain('Inbox (deleted)'));
  expect(reads()).toBe(before + 1);
});
