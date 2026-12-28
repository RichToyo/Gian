/**
 * v0.8.5: a file in a message of a session or on a bot's page opens in Preview,
 * as in IM; its card says when it is gone. A picture there is as before.
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ImageZoomContext, UserMessage, type MsgItem } from '@gian/chat-ui';
import { LocaleProvider } from '../src/i18n/index.js';
import { MessageFilesProvider } from '../src/panels8/MessageFiles.js';
import { PreviewRouteContext, type PreviewRoute } from '../src/panels8/preview-routing.js';
import { markFileGone } from '../src/panels8/shared-file.js';
import { MenuProvider } from '../src/ui/index.js';

const url = (name: string) => `/api/sessions/s1/attachments/1a2b3c4d-${name}`;
const attachment = (name: string, mime: string, size?: number) => ({ name, mime, url: url(name), ...(size !== undefined && { size }) });
let route: PreviewRoute;
const zoom = vi.fn();
const show = (item: Partial<MsgItem>) => render(
  <LocaleProvider><MenuProvider>
    <ImageZoomContext.Provider value={zoom}>
      <PreviewRouteContext.Provider value={route}>
        <MessageFilesProvider><UserMessage item={{ kind: 'user', id: 'm1', turn: 1, ts: 1, text: 'See this', ...item } as MsgItem} /></MessageFilesProvider>
      </PreviewRouteContext.Provider>
    </ImageZoomContext.Provider>
  </MenuProvider></LocaleProvider>,
);

beforeEach(() => { route = { openPath: vi.fn(), openAttachment: vi.fn(), openUrl: vi.fn(() => true) }; });
afterEach(() => { vi.unstubAllGlobals(); zoom.mockReset(); });

describe('a file in a session’s message', () => {
  it('opens in Preview, as a passing tab or one that stays, and is no link', () => {
    const { container } = show({ attachments: [attachment('notes.md', 'text/markdown', 2048)] });
    const open = screen.getByRole('button', { name: 'notes.md' });
    expect(open).toHaveTextContent('notes.md2.0 KB');
    expect(container.querySelector('a')).toBeNull();
    fireEvent.click(open);
    expect(route.openAttachment).toHaveBeenLastCalledWith({ key: url('notes.md'), name: 'notes.md', url: url('notes.md'), type: 'text/markdown', size: 2048 }, { pin: false });
    fireEvent.click(open, { metaKey: true });
    expect(route.openAttachment).toHaveBeenLastCalledWith(expect.objectContaining({ key: url('notes.md') }), { pin: true });
    fireEvent.doubleClick(open);
    expect(route.openAttachment).toHaveBeenLastCalledWith(expect.objectContaining({ key: url('notes.md') }), { pin: true });
  });

  it('saves from its menu, and says when the file is gone', async () => {
    const user = userEvent.setup();
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 200 })));
    show({ attachments: [attachment('all.zip', 'application/zip')] });
    await user.click(screen.getByRole('button', { name: 'More actions for all.zip' }));
    expect(within(await screen.findByRole('menu')).getAllByRole('menuitem').map(entry => entry.textContent)).toEqual(['Open in new tab', 'Download']);
    await user.click(screen.getByRole('menuitem', { name: 'Download' }));
    await waitFor(() => expect(click).toHaveBeenCalledTimes(1));
    expect(route.openAttachment).not.toHaveBeenCalled();
    act(() => markFileGone(url('all.zip')));
    expect(screen.getByRole('button', { name: 'all.zip. This file isn’t there any more' })).toHaveTextContent('This file isn’t there any more');
    click.mockRestore();
  });

  it('opens from its name inside the words, too', () => {
    show({ text: '', attachments: [attachment('notes.md', 'text/markdown')], composerDocument: { version: 1, segments: [
      { type: 'text', text: 'Read ' }, { type: 'reference', id: 'r1', kind: 'attachment', label: 'notes.md', attachment_index: 0 },
    ] } as unknown as NonNullable<MsgItem['composerDocument']> });
    fireEvent.click(screen.getByRole('button', { name: /notes\.md/ }));
    expect(route.openAttachment).toHaveBeenCalledWith(expect.objectContaining({ key: url('notes.md'), type: 'text/markdown' }), { pin: false });
    fireEvent.click(screen.getByRole('button', { name: /notes\.md/ }), { metaKey: true });
    expect(route.openAttachment).toHaveBeenLastCalledWith(expect.objectContaining({ key: url('notes.md') }), { pin: true });
  });

  it('leaves a picture as it was', () => {
    const { container } = show({ attachments: [attachment('shot.png', 'image/png')] });
    fireEvent.click(container.querySelector('a.msg-att.zoomable')!);
    expect(zoom).toHaveBeenCalledWith(url('shot.png'), 'shot.png');
    expect(route.openAttachment).not.toHaveBeenCalled();
  });

  it('leaves a picture inside the words as it was, too', () => {
    show({ text: '', attachments: [attachment('shot.png', 'image/png')], composerDocument: { version: 1, segments: [
      { type: 'text', text: 'See ' }, { type: 'reference', id: 'r1', kind: 'attachment', label: 'shot.png', attachment_index: 0 },
    ] } as unknown as NonNullable<MsgItem['composerDocument']> });
    const name = screen.getByRole('button', { name: /shot\.png/ });
    fireEvent.click(name);
    expect(zoom).toHaveBeenCalledTimes(1);
    fireEvent.doubleClick(name);
    expect(route.openAttachment).not.toHaveBeenCalled();
  });
});
