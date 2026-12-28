/**
 * 0.8 S13 (M9.3, M9.7–8, M1.12): conversation clicks reach Panel 2 ›
 * Preview — paths — sent pictures open the image lightbox, and web URLs
 * reach Browser; a relative IM path whose sender workspace is unknown stays unresolved (M1.H3);
 * closing the last Preview tab closes Panel 2.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ImageZoomContext } from '@gian/chat-ui';
import { LocaleProvider } from '../src/i18n/index.js';
import { SentAttachments } from '../src/im-composer/SentAttachments.js';
import { PreviewPanel } from '../src/panels8/PreviewPanel.js';
import { __resetPreviewForTests, getPreview, openPreview, updatePreview } from '../src/panels8/preview-model.js';
import { openImLink, PreviewRouteContext, routeImLink, type PreviewRoute } from '../src/panels8/preview-routing.js';

beforeEach(() => { __resetPreviewForTests(); });
afterEach(() => { __resetPreviewForTests(); vi.restoreAllMocks(); });

function route(overrides: Partial<PreviewRoute> = {}): PreviewRoute {
  return { openPath: vi.fn(), openAttachment: vi.fn(), openUrl: vi.fn(() => true), ...overrides };
}

describe('IM links and path chips (M1.12, fixtures until S03)', () => {
  it.each([
    ['https://example.com/a?b=1', {}, { kind: 'browser', url: 'https://example.com/a?b=1' }],
    ['/Users/me/acme/src/app.ts:42', {}, { kind: 'preview', path: '/Users/me/acme/src/app.ts', line: 42 }],
    ['file:///Users/me/acme/My%20Notes.md#L7', {}, { kind: 'preview', path: '/Users/me/acme/My Notes.md', line: 7 }],
    ['~/Downloads/report.pdf', { home: '/Users/me' }, { kind: 'preview', path: '/Users/me/Downloads/report.pdf', line: null }],
    ['~/Downloads/report.pdf', {}, { kind: 'unresolved', path: '~/Downloads/report.pdf' }],
    ['src/cart/store.ts:12:3', { senderRoot: '/Users/me/acme/' }, { kind: 'preview', path: '/Users/me/acme/src/cart/store.ts', line: 12 }],
    ['../infra/main.tf', { senderRoot: '/Users/me/code/acme' }, { kind: 'preview', path: '/Users/me/code/infra/main.tf', line: null }],
    // M1.H3: the Host doesn't say which workspace a sender meant yet.
    ['src/cart/store.ts', {}, { kind: 'unresolved', path: 'src/cart/store.ts' }],
  ] as const)('%s → %j', (target, context, expected) => {
    expect(routeImLink(target, context)).toEqual(expected);
  });

  it('opens paths in Preview (ephemeral unless pinned) and URLs in Browser, with a window fallback', () => {
    const r = route();
    expect(openImLink(r, '/Users/me/acme/README.md')).toMatchObject({ kind: 'preview' });
    expect(r.openPath).toHaveBeenLastCalledWith('/Users/me/acme/README.md', { pin: false, line: null });
    openImLink(r, '/Users/me/acme/README.md:3', {}, true);
    expect(r.openPath).toHaveBeenLastCalledWith('/Users/me/acme/README.md', { pin: true, line: 3 });
    openImLink(r, 'https://gian.dev');
    expect(r.openUrl).toHaveBeenCalledWith('https://gian.dev');

    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    openImLink(route({ openUrl: vi.fn(() => false) }), 'https://gian.dev/docs');
    expect(open).toHaveBeenCalledWith('https://gian.dev/docs', '_blank', 'noopener,noreferrer');

    const unresolved = route();
    expect(openImLink(unresolved, 'notes.md')).toEqual({ kind: 'unresolved', path: 'notes.md' });
    expect(unresolved.openPath).not.toHaveBeenCalled();
  });
});

describe('sent pictures (Q20, M9.7)', () => {
  const props = {
    entryId: 'e1', testId: 'sent',
    attachmentUrl: (ref: string) => `/api/pa/channels/build/entries/e1/attachments/${ref}`,
    attachments: [{ ref: 'img-1', name: 'chart.png', kind: 'image' as const }],
  };

  it('opens in the lightbox instead of Preview even when a Preview route exists', async () => {
    const user = userEvent.setup();
    const zoom = vi.fn();
    const r = route();
    render(
      <LocaleProvider>
        <ImageZoomContext.Provider value={zoom}>
          <PreviewRouteContext.Provider value={r}><SentAttachments {...props} /></PreviewRouteContext.Provider>
        </ImageZoomContext.Provider>
      </LocaleProvider>,
    );
    await user.click(within(screen.getByTestId('sent-image-img-1')).getByRole('button', { name: 'Open chart.png' }));
    expect(zoom).toHaveBeenCalledWith('/api/pa/channels/build/entries/e1/attachments/img-1', 'chart.png');
    expect(r.openAttachment).not.toHaveBeenCalled();
  });

  it('keep the lightbox where there is no Preview route', async () => {
    const user = userEvent.setup();
    const zoom = vi.fn();
    render(<LocaleProvider><ImageZoomContext.Provider value={zoom}><SentAttachments {...props} /></ImageZoomContext.Provider></LocaleProvider>);
    await user.click(within(screen.getByTestId('sent-image-img-1')).getByRole('button', { name: 'Open chart.png' }));
    expect(zoom).toHaveBeenCalledWith('/api/pa/channels/build/entries/e1/attachments/img-1', 'chart.png');
  });

  it('is an ephemeral Preview tab the next click replaces, kept by a pin', () => {
    const a = { kind: 'attachment' as const, key: 'e1:a', name: 'a.png', url: '/a' };
    const b = { kind: 'attachment' as const, key: 'e1:b', name: 'b.png', url: '/b' };
    let state = openPreview({ tabs: [], activeId: null }, a);
    expect(state.tabs).toEqual([{ id: 'attachment:e1:a', ref: a, ephemeral: true }]);
    state = openPreview(state, b);
    expect(state.tabs.map(tab => tab.id)).toEqual(['attachment:e1:b']);
    state = openPreview(state, a, { pin: true });
    expect(state.tabs.map(tab => [tab.id, tab.ephemeral])).toEqual([['attachment:e1:b', true], ['attachment:e1:a', false]]);
  });
});

describe('Preview tab rules (M9.3)', () => {
  it('closing the last tab closes Panel 2; closing one of several does not', async () => {
    const user = userEvent.setup();
    const onEmptied = vi.fn();
    updatePreview(state => openPreview(openPreview(state, { kind: 'attachment', key: 'x', name: 'x.png', url: '/x' }, { pin: true }),
      { kind: 'attachment', key: 'y', name: 'y.png', url: '/y' }, { pin: true }));
    render(
      <LocaleProvider>
        <PreviewPanel face={tab => ({ title: tab.ref.kind === 'attachment' ? tab.ref.name : '', icon: null })} render={() => <p>body</p>} onEmptied={onEmptied} />
      </LocaleProvider>,
    );
    await user.click(screen.getByTestId('preview-close-attachment:y'));
    expect(onEmptied).not.toHaveBeenCalled();
    expect(getPreview().tabs).toHaveLength(1);
    await user.click(screen.getByTestId('preview-close-attachment:x'));
    expect(onEmptied).toHaveBeenCalledTimes(1);
    expect(getPreview().tabs).toHaveLength(0);
  });
});
