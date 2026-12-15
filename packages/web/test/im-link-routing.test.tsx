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

async function mount(route: PreviewRoute | null) {
  const rooms = fixtureRooms();
  const history = (rooms[0] as unknown as { history: { items: Array<{ text: string }> } }).history;
  history.items[0]!.text = TEXT;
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

  it('keeps chat-ui defaults where there is no Preview route (no App, Remote Web)', async () => {
    const { link } = await mount(null);
    const docs = (await link('the docs')).closest('a');
    expect(docs).toHaveAttribute('href', 'https://gian.dev/docs');
    expect(docs).toHaveAttribute('target', '_blank');
  });
});
