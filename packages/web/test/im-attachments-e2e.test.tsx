import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ImageZoomContext } from '@gian/chat-ui';
import { LocaleProvider } from '../src/i18n/index.js';
import { PreviewRouteContext, type PreviewRoute } from '../src/panels8/preview-routing.js';
import { SentAttachments } from '../src/im-composer/SentAttachments.js';
import { clearSent, rememberSent } from '../src/im-composer/sent.js';
import { NO_PARTS } from '../src/im-composer/model.js';
import { TimelineRows } from '../src/conversations/ConversationMessages.js';
import { ConversationView } from '../src/conversations/ConversationView.js';
import { ConversationStore } from '../src/conversations/conversation-store.js';
import { fixtureConversations } from '../src/conversations/fixture-conversations.js';
import { clearScopeMemory } from '../src/conversations/scope-memory.js';
import { StartDmDialog } from '../src/conversations/StartDmDialog.js';
import type { ConversationRoot } from '../src/conversations/shared-types.js';

beforeAll(() => {
  Element.prototype.scrollIntoView ??= function scrollIntoView() {};
  URL.createObjectURL ??= () => 'blob:optimistic-preview';
  URL.revokeObjectURL ??= () => {};
});

afterEach(() => {
  clearSent();
  clearScopeMemory();
  vi.unstubAllGlobals();
});

describe('SentAttachments optimistic preview, reload hydration, and preview routing', () => {
  it('renders optimistic blob previews immediately via rememberSent even while server attachments are empty', async () => {
    const zoom = vi.fn();
    const user = userEvent.setup();
    rememberSent('entry-opt', {
      ...NO_PARTS,
      uploads: [{
        id: 'up-1',
        kind: 'image',
        source: 'screenshot',
        name: 'Screenshot 2026-12-16 at 10.00.00.png',
        mime: 'image/png',
        size: 128,
        previewUrl: 'blob:shot-1',
        state: 'ready',
        path: '/data/channels/ch-1/attachments/up-1.png',
        error: null,
      }],
    });

    render(
      <LocaleProvider>
        <ImageZoomContext.Provider value={zoom}>
          <SentAttachments
            entryId="entry-opt"
            attachments={[]}
            testId="sent-opt"
            attachmentUrl={ref => `/api/pa/channels/ch-1/entries/entry-opt/attachments/${ref}`}
          />
        </ImageZoomContext.Provider>
      </LocaleProvider>,
    );

    const tile = screen.getByTestId('sent-image-up-1');
    expect(tile.querySelector('img')).toHaveAttribute('src', 'blob:shot-1');
    expect(within(tile).getByText('Screenshot')).toBeInTheDocument();
    await user.click(within(tile).getByRole('button', { name: 'Open Screenshot 2026-12-16 at 10.00.00.png' }));
    expect(zoom).toHaveBeenCalledWith('blob:shot-1', 'Screenshot 2026-12-16 at 10.00.00.png');
  });

  it('falls back from a broken optimistic blob URL to the durable server attachment URL and opens in PreviewRoute', async () => {
    const openAttachment = vi.fn();
    const route: PreviewRoute = { openPath: vi.fn(), openAttachment, openUrl: vi.fn(() => true) };
    const user = userEvent.setup();
    rememberSent('entry-fallback', {
      ...NO_PARTS,
      uploads: [{
        id: 'up-2',
        kind: 'image',
        source: 'paste',
        name: 'chart.png',
        mime: 'image/png',
        size: 256,
        previewUrl: 'blob:revoked-local',
        state: 'ready',
        path: '/data/channels/ch-1/attachments/abc-chart.png',
        error: null,
      }],
    });

    render(
      <LocaleProvider>
        <PreviewRouteContext.Provider value={route}>
          <SentAttachments
            entryId="entry-fallback"
            attachments={[{ ref: 'abc-chart.png', name: 'chart.png', kind: 'image' }]}
            testId="sent-fallback"
            attachmentUrl={ref => `/api/pa/channels/ch-1/entries/entry-fallback/attachments/${ref}`}
          />
        </PreviewRouteContext.Provider>
      </LocaleProvider>,
    );

    const tile = screen.getByTestId('sent-image-abc-chart.png');
    const img = tile.querySelector('img')!;
    expect(img).toHaveAttribute('src', 'blob:revoked-local');
    fireEvent.error(img);
    expect(tile.querySelector('img')).toHaveAttribute('src', '/api/pa/channels/ch-1/entries/entry-fallback/attachments/abc-chart.png');
    await user.click(within(tile).getByRole('button', { name: 'Open chart.png' }));
    expect(openAttachment).toHaveBeenCalledWith({
      key: 'entry-fallback:abc-chart.png',
      name: 'chart.png',
      url: '/api/pa/channels/ch-1/entries/entry-fallback/attachments/abc-chart.png',
    });
  });
});

describe('ConversationMessages image-only rows', () => {
  const makeRoot = (id: string, text: string, attachments: ConversationRoot['attachments']): ConversationRoot => ({
    kind: 'post',
    id,
    seq: 1,
    createdAt: Date.UTC(2026, 11, 16, 10, 0, 0),
    author: { kind: 'owner', id: 'owner-local', name: 'Owner' },
    text,
    mentionedBotIds: [],
    attachments,
    summary: { replyCount: 0, latestReply: null, hasUnreadReplies: false },
  });

  it('omits empty markdown body for image-only messages while keeping caption text when present', () => {
    const imageOnly = makeRoot('m-img', '', [{ ref: 'shot-1.png', name: 'Screenshot 2026-12-16 at 10.00.00.png', kind: 'image' }]);
    const captioned = makeRoot('m-cap', 'Check this UI', [{ ref: 'shot-2.png', name: 'diagram.png', kind: 'image' }]);
    render(
      <LocaleProvider>
        <TimelineRows
          channelId="ch-design"
          bots={new Map()}
          activeRootId={null}
          onOpenThread={vi.fn()}
          roots={new Map([[imageOnly.id, imageOnly], [captioned.id, captioned]])}
          items={[
            { type: 'post', key: imageOnly.id, message: imageOnly },
            { type: 'post', key: captioned.id, message: captioned },
          ]}
        />
      </LocaleProvider>,
    );

    const imgRow = screen.getByTestId('post-m-img');
    expect(imgRow.querySelector('.cv-bd')).toBeNull();
    expect(within(imgRow).getByTestId('sent-image-shot-1.png').querySelector('img')).toHaveAttribute(
      'src',
      '/api/pa/channels/ch-design/entries/m-img/attachments/shot-1.png',
    );

    const capRow = screen.getByTestId('post-m-cap');
    expect(capRow.querySelector('.cv-bd')).toHaveTextContent('Check this UI');
    expect(within(capRow).getByTestId('sent-image-shot-2.png').querySelector('img')).toHaveAttribute(
      'src',
      '/api/pa/channels/ch-design/entries/m-cap/attachments/shot-2.png',
    );
  });
});

describe('ConversationView DM uploader fallback', () => {
  it('falls back to channel attachment upload in a DM when no session uploader is provided', async () => {
    const posted: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      if (!(init?.body instanceof FormData)) return new Response('{}', { status: 404 });
      posted.push(url);
      const file = init.body.get('file') as File;
      return new Response(JSON.stringify({
        id: 'dm-up-1.png',
        ref: 'dm-up-1.png',
        path: `/store/channels/inbox-dm/attachments/${file.name}`,
        name: file.name,
        size: file.size,
        mime: file.type,
      }), { status: 201, headers: { 'Content-Type': 'application/json' } });
    }));

    const adapter = fixtureConversations();
    const store = new ConversationStore(adapter);
    await act(async () => { await store.loadDirectory(); });

    render(
      <LocaleProvider>
        <ConversationView
          store={store}
          channelId="inbox-dm"
          bots={new Map()}
          pane={null}
          onPane={vi.fn()}
          onOpenWorker={vi.fn()}
          upload={null}
        />
      </LocaleProvider>,
    );
    await screen.findByTestId('timeline');

    const form = screen.getByTestId('main-composer');
    const png = new File([new Uint8Array([137, 80, 78, 71])], 'paste.png', { type: 'image/png' });
    fireEvent.paste(within(form).getByRole('textbox'), {
      clipboardData: {
        items: [{ kind: 'file', type: 'image/png', getAsFile: () => png }],
        getData: () => '',
      },
    });
    await waitFor(() => expect(posted).toEqual(['/api/pa/channels/inbox-dm/attachments']));
  });
});

describe('StartDmDialog i18n coverage', () => {
  it('renders localized dialog strings and error/empty states via useT()', async () => {
    vi.stubGlobal('fetch', vi.fn(async (path: string) => {
      if (path === '/api/pa/remote-bots') return Response.json({ items: [] });
      if (path === '/api/im/dm/search?q=') return new Response(null, { status: 500 });
      return new Response(null, { status: 500 });
    }));

    const user = userEvent.setup();
    render(
      <LocaleProvider>
        <StartDmDialog
          bots={[{ id: 'b1', name: 'Alpha', deletedAt: null }] as never}
          onClose={vi.fn()}
          onOpen={vi.fn()}
        />
      </LocaleProvider>,
    );

    const dialog = screen.getByRole('dialog', { name: 'Start DM' });
    expect(within(dialog).getByRole('heading', { name: 'Start DM' })).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Close' })).toBeInTheDocument();
    expect(await within(dialog).findByText('Remote bots unavailable')).toBeInTheDocument();
    expect(within(dialog).getByText('Local')).toBeInTheDocument();

    await user.click(within(dialog).getByText('Alpha'));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Could not open DM. Try again.');

    const input = within(dialog).getByPlaceholderText('Search bots');
    await user.type(input, 'no-such-bot');
    expect(within(dialog).queryByText('Alpha')).toBeNull();
  });
});
