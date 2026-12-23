/**
 * 0.8.3 WS-1: every link surface goes through the one shared click handler
 * (links/external-link-click.ts). For an IM message, a Session transcript
 * and the Markdown File Preview, an Option-click on a web link opens the
 * default browser and never reaches the surface's own route, while a plain
 * click keeps the surface's current behavior.
 */
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../src/i18n/index.js';
import { ConversationStore } from '../src/conversations/conversation-store.js';
import { fixtureConversations, fixtureRooms } from '../src/conversations/fixture-conversations.js';
import { createRuntime, HostConversationTab } from '../src/conversations/HostConversations.js';
import { PreviewRouteContext, type PreviewRoute } from '../src/panels8/preview-routing.js';
import { Transcript } from '../src/transcript/Transcript.js';
import { LinkBehaviorProvider } from '../src/links/LinkBehaviorProvider.js';
import { Sheet, type SheetTab } from '../src/components/Sheet.js';
import { installLinkClickHandler } from '../src/links/external-link-click.js';
import type { BotView } from '../src/bots/bots-client.js';
import type { MsgItem } from '../src/types.js';

vi.mock('mermaid', () => ({ default: { initialize: vi.fn(), parse: vi.fn(), render: vi.fn() } }));

beforeAll(() => { Element.prototype.scrollIntoView ??= function scrollIntoView() {}; });

let openExternalUrl: ReturnType<typeof vi.fn>;
let openWindow: ReturnType<typeof vi.fn>;
let uninstall: () => void;
/** Clicks that reach the document's bubble phase are cancelled here so
 *  jsdom never tries to navigate; the spy shows the click got through. */
let reachedDocument: ReturnType<typeof vi.fn>;

beforeEach(() => {
  openExternalUrl = vi.fn().mockResolvedValue(true);
  openWindow = vi.fn();
  uninstall = installLinkClickHandler(document, { bridge: () => ({ openExternalUrl }), openWindow });
  reachedDocument = vi.fn((event: Event) => event.preventDefault());
  document.addEventListener('click', reachedDocument);
});

afterEach(() => {
  uninstall();
  document.removeEventListener('click', reachedDocument);
  vi.restoreAllMocks();
  localStorage.clear();
});

async function expectOpenedExternally(url: string) {
  await vi.waitFor(() => expect(openExternalUrl).toHaveBeenCalledWith(url));
  expect(openExternalUrl).toHaveBeenCalledTimes(1);
  expect(openWindow).not.toHaveBeenCalled();
}

describe('IM message links', () => {
  async function mountIm(route: PreviewRoute, text: string) {
    const rooms = fixtureRooms();
    const history = (rooms[0] as unknown as { history: { items: Array<{ text: string }> } }).history;
    history.items[0]!.text = text;
    const store = new ConversationStore(fixtureConversations(rooms));
    await act(async () => { await store.loadDirectory(); });
    const runtime = createRuntime(store, null);
    const channelId = store.getSnapshot().directory.find(entry => entry.kind === 'group')!.channelId;
    render(
      <LocaleProvider>
        <PreviewRouteContext.Provider value={route}>
          <HostConversationTab runtime={runtime} channelId={channelId} bots={[] as BotView[]} agentOf={() => null} onOpenWorker={() => undefined} />
        </PreviewRouteContext.Provider>
      </LocaleProvider>,
    );
    return screen.findByTestId(`conversation-${channelId}`);
  }

  it('Option-click opens the default browser; a plain click keeps the Browser route', async () => {
    const route: PreviewRoute = { openPath: vi.fn(), openAttachment: vi.fn(), openUrl: vi.fn(() => true) };
    const root = await mountIm(route, 'Read [the docs](https://example.com/docs) or [mail](mailto:dev@example.com).');
    const docs = await within(root).findByText('the docs');

    expect(fireEvent.click(docs, { altKey: true })).toBe(false);
    await expectOpenedExternally('https://example.com/docs');
    expect(route.openUrl).not.toHaveBeenCalled();
    expect(reachedDocument).not.toHaveBeenCalled();

    fireEvent.click(docs);
    expect(route.openUrl).toHaveBeenCalledWith('https://example.com/docs');
    expect(openExternalUrl).toHaveBeenCalledTimes(1);

    // Other schemes are never sent to the default browser.
    fireEvent.click(within(root).getByText('mail'), { altKey: true });
    expect(openExternalUrl).toHaveBeenCalledTimes(1);
  });

  it('Cmd-click keeps the current route', async () => {
    const route: PreviewRoute = { openPath: vi.fn(), openAttachment: vi.fn(), openUrl: vi.fn(() => true) };
    const root = await mountIm(route, 'Read [the docs](https://example.com/docs).');
    fireEvent.click(await within(root).findByText('the docs'), { altKey: true, metaKey: true });
    expect(openExternalUrl).not.toHaveBeenCalled();
    expect(route.openUrl).toHaveBeenCalledWith('https://example.com/docs');
  });
});

describe('Session transcript links', () => {
  function assistant(text: string): MsgItem {
    return { kind: 'assistant', id: 'a-1', text, exec: 'claude', ts: 1_000, turn: 1 };
  }

  function mountTranscript(openUrlInBrowser: (url: string) => boolean) {
    return render(
      <LinkBehaviorProvider openFileInSheet={vi.fn()} openRelativeFileHref={vi.fn()} openUrlInBrowser={openUrlInBrowser}>
        <Transcript
          items={[
            { kind: 'user', id: 'u-1', text: 'where are the docs?', exec: 'claude', ts: 500, turn: 1 },
            assistant('See [the guide](https://example.com/guide), [notes](notes/todo.md) and https://example.com/raw.'),
          ]}
          pending={false}
          onApprove={vi.fn()}
        />
      </LinkBehaviorProvider>,
    );
  }

  it('Option-click opens the default browser; a plain click opens the built-in Browser', () => {
    const openUrlInBrowser = vi.fn(() => true);
    mountTranscript(openUrlInBrowser);
    const guide = screen.getByText('the guide');

    expect(fireEvent.click(guide, { altKey: true })).toBe(false);
    expect(openUrlInBrowser).not.toHaveBeenCalled();

    fireEvent.click(guide);
    expect(openUrlInBrowser).toHaveBeenCalledWith('https://example.com/guide');
    return expectOpenedExternally('https://example.com/guide');
  });

  it('covers linkified bare URLs and leaves relative links alone', async () => {
    const openUrlInBrowser = vi.fn(() => true);
    mountTranscript(openUrlInBrowser);
    fireEvent.click(screen.getByText('notes'), { altKey: true });
    expect(openExternalUrl).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('https://example.com/raw'), { altKey: true });
    await expectOpenedExternally('https://example.com/raw');
    expect(openUrlInBrowser).not.toHaveBeenCalled();
  });
});

describe('Markdown File Preview links', () => {
  const actions = { activateTab: () => {}, closeTab: () => {}, pinTab: () => {}, setTabViewMode: () => {} };

  function mdTab(source: string): SheetTab {
    return {
      id: 't1', group: 'files', name: 'README.md', kind: 'file', icoKind: 'md', ico: 'MD',
      lines: source.split('\n').map((line, index) => [String(index + 1), line] as [string, string]),
      fullPath: '/tmp/demo/README.md', viewMode: 'preview',
    };
  }

  it('Option-click opens the default browser; a plain click keeps the current anchor', async () => {
    render(
      <Sheet tabs={[mdTab('# Readme\n\nSee [the site](https://example.com/site) and [file](file:///tmp/demo/a.md).')]}
             activeByGroup={{ files: 't1' }} activeGroup="files" actions={actions} />,
    );
    const site = await screen.findByText('the site');

    expect(fireEvent.click(site, { altKey: true })).toBe(false);
    expect(reachedDocument).not.toHaveBeenCalled();
    await expectOpenedExternally('https://example.com/site');

    fireEvent.click(site);
    expect(reachedDocument).toHaveBeenCalledTimes(1);
    expect(openExternalUrl).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByText('file'), { altKey: true });
    expect(openExternalUrl).toHaveBeenCalledTimes(1);
  });

  it('a middle click is left to the platform', async () => {
    render(
      <Sheet tabs={[mdTab('[the site](https://example.com/site)')]}
             activeByGroup={{ files: 't1' }} activeGroup="files" actions={actions} />,
    );
    fireEvent.click(await screen.findByText('the site'), { altKey: true, button: 1 });
    expect(openExternalUrl).not.toHaveBeenCalled();
    expect(reachedDocument).toHaveBeenCalledTimes(1);
  });
});
