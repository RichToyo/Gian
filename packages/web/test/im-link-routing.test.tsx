/**
 * 0.8 integration (lanes B + C; M1.12, M9.3, M1.H3): links in local IM rows
 * (lane B, S03) take lane C's S13 route. A path opens in Panel 2 › Preview,
 * a web URL opens in Browser, and a relative path whose sender workspace
 * the Host doesn't report stays unresolved and says so.
 */
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../src/i18n/index.js';
import { ConversationStore } from '../src/conversations/conversation-store.js';
import { fixtureConversations, fixtureRooms } from '../src/conversations/fixture-conversations.js';
import { createRuntime, HostConversationTab } from '../src/conversations/HostConversations.js';
import { PreviewRouteContext, type PreviewRoute } from '../src/panels8/preview-routing.js';
import * as feedback from '../src/feedback.js';
import type { BotView } from '../src/bots/bots-client.js';

beforeAll(() => { Element.prototype.scrollIntoView ??= function scrollIntoView() {}; });
afterEach(() => { vi.restoreAllMocks(); localStorage.clear(); });

const TEXT = 'See [the store](/Users/me/acme/src/cart/store.ts:12), [the docs](https://gian.dev/docs) and [my notes](notes/todo.md).';

async function mount(route: PreviewRoute | null, text = TEXT) {
  const rooms = fixtureRooms();
  const history = (rooms[0] as unknown as { history: { items: Array<{ text: string }> } }).history;
  history.items[0]!.text = text;
  const store = new ConversationStore(fixtureConversations(rooms));
  await act(async () => { await store.loadDirectory(); });
  const runtime = createRuntime(store, null);
  const channelId = store.getSnapshot().directory.find(entry => entry.kind === 'group')!.channelId;
  const tab = <HostConversationTab runtime={runtime} channelId={channelId} bots={[] as BotView[]} agentOf={() => null} onOpenWorker={() => undefined} />;
  render(<LocaleProvider>{route ? <PreviewRouteContext.Provider value={route}>{tab}</PreviewRouteContext.Provider> : tab}</LocaleProvider>);
  const root = await screen.findByTestId(`conversation-${channelId}`);
  const link = (name: string) => within(root).findByText(name);
  return { link, user: userEvent.setup() };
}

describe('local IM links → Preview / Browser (M1.12)', () => {
  it('opens an absolute path in Preview at its line, a URL in Browser, and leaves a relative path unresolved with a note', async () => {
    const route: PreviewRoute = { openPath: vi.fn(), openAttachment: vi.fn(), openUrl: vi.fn(() => true) };
    const toast = vi.spyOn(feedback, 'toast');
    const { link, user } = await mount(route);

    await user.click(await link('the store'));
    expect(route.openPath).toHaveBeenCalledWith('/Users/me/acme/src/cart/store.ts', { pin: false, line: 12 });

    await user.click(await link('the docs'));
    expect(route.openUrl).toHaveBeenCalledWith('https://gian.dev/docs');

    await user.click(await link('my notes'));
    expect(route.openPath).toHaveBeenCalledTimes(1);
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ kind: 'info', message: expect.stringContaining('notes/todo.md') }));
  });

  it('routes file URIs, encoded paths, auto-linkified absolute paths, and home paths to Preview', async () => {
    const route: PreviewRoute = { openPath: vi.fn(), openAttachment: vi.fn(), openUrl: vi.fn(() => true) };
    const notes = '/Users/me/.gian/bots/bot-1/memory/notes/b9-integration.md';
    const spaced = '/Users/me/Library/Application Support/Gian/release notes.md';
    const text = `[notes](file://${notes}) [spaced](file://${spaced.replaceAll(' ', '%20')}) /tmp/report.md:9:2 ~/notes/todo.md`;
    const { link, user } = await mount(route, text);

    await user.click(await link('notes'));
    expect(route.openPath).toHaveBeenCalledWith(notes, { line: null });
    await user.click(await link('spaced'));
    expect(route.openPath).toHaveBeenCalledWith(spaced, { line: null });
    await user.click(await link('/tmp/report.md:9:2'));
    expect(route.openPath).toHaveBeenCalledWith('/tmp/report.md', { line: 9 });
    await user.click(await link('~/notes/todo.md'));
    expect(route.openPath).toHaveBeenCalledWith('~/notes/todo.md', { line: null });
  });

  it('keeps chat-ui defaults where there is no Preview route (no App, Remote Web)', async () => {
    const { link } = await mount(null);
    const docs = (await link('the docs')).closest('a');
    expect(docs).toHaveAttribute('href', 'https://gian.dev/docs');
    expect(docs).toHaveAttribute('target', '_blank');
  });
});
