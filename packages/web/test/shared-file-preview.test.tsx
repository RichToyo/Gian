/**
 * v0.8.4: a file sent in a conversation, in Preview: a picture, a text that can
 * be read, "no preview", and "isn't there any more". And the picture viewer:
 * it takes the focus, gives it back, and keeps its keys to itself.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ImageLightbox } from '../src/components/ImageLightbox.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { AttachmentPreviewView } from '../src/panels8/preview-routing.js';
import { PREVIEW_TEXT_BYTES, previewKind } from '../src/panels8/shared-file.js';

function host(body: BodyInit | null, status = 200) {
  const calls: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => { calls.push(`${init.method ?? 'GET'} ${url}`); return new Response(body, { status }); }));
  return calls;
}
const show = (name: string, type?: string, url = `/api/pa/channels/build/attachments/${name}`) =>
  render(<LocaleProvider><AttachmentPreviewView name={name} url={url} {...(type ? { type } : {})} /></LocaleProvider>);
afterEach(() => { vi.unstubAllGlobals(); });

describe('Preview of a sent file', () => {
  it('goes by the type and the name', () => {
    expect([['a.png', ''], ['a', 'image/webp'], ['notes.md', 'text/plain; charset=utf-8'], ['a.csv', ''], ['run', 'text/x-log'], ['a.json', 'application/json'], ['a.zip', 'application/zip'], ['a.pdf', 'application/pdf'], ['a', '']]
      .map(([name, type]) => previewKind(name!, type!))).toEqual(['image', 'image', 'markdown', 'text', 'text', 'text', 'none', 'none', 'none']);
  });

  it('draws a picture without reading it here, as before', () => {
    const calls = host(null);
    show('crane.png');
    expect(screen.getByRole('img', { name: 'crane.png' })).toHaveAttribute('src', '/api/pa/channels/build/attachments/crane.png');
    expect(screen.getByRole('button', { name: 'Open in browser' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Download' })).toHaveAttribute('download', 'crane.png');
    expect(calls).toEqual([]);
  });

  it('shows a text as it is, and Markdown as it is meant', async () => {
    host('# Plan\n\n- one');
    const text = show('log.txt', 'text/plain');
    await waitFor(() => expect(document.querySelector('.p8-attachment-text pre')).toHaveTextContent('# Plan - one'));
    text.unmount();
    host('# Plan\n\n- one');
    show('plan.md', 'text/plain');
    expect(await screen.findByRole('heading', { name: 'Plan' })).toBeInTheDocument();
  });

  it('reads the beginning of a long one and says so', async () => {
    host('x'.repeat(PREVIEW_TEXT_BYTES + 10));
    show('long.log', 'text/plain');
    await waitFor(() => expect(screen.getByTestId('preview-attachment-text')).toHaveTextContent('This is the beginning of the file (512 KB).'));
    expect(document.querySelector('pre')!.textContent).toHaveLength(PREVIEW_TEXT_BYTES);
  });

  it('says that there is no preview, for a type it does not know and for a text that is none', async () => {
    const calls = host(new Uint8Array([80, 75, 0, 4]));
    const zip = show('all.zip', 'application/zip');
    expect(screen.getByTestId('preview-attachment-none')).toHaveTextContent('There’s no preview for this kind of file.');
    // Its content isn't read; only whether it is there.
    await waitFor(() => expect(calls).toEqual(['HEAD /api/pa/channels/build/attachments/all.zip']));
    expect(screen.getByRole('link', { name: 'Download' })).toBeInTheDocument();
    zip.unmount();
    show('strange.txt', 'text/plain');
    expect(await screen.findByTestId('preview-attachment-none')).toBeInTheDocument();
  });

  it('says that it is gone, and offers no download of nothing', async () => {
    host('{}', 404);
    const zip = show('gone.zip', 'application/zip');
    expect(await screen.findByTestId('preview-attachment-gone')).toHaveTextContent('This file isn’t there any more');
    zip.unmount();
    show('gone.txt', 'text/plain');
    expect(await screen.findByTestId('preview-attachment-gone')).toHaveTextContent('This file isn’t there any more');
    expect(screen.queryByRole('link', { name: 'Download' })).toBeNull();
    show('gone.png');
    fireEvent.error(screen.getByRole('img', { name: 'gone.png' }));
    await waitFor(() => expect(screen.getAllByTestId('preview-attachment-gone')).toHaveLength(2));
  });

  it('says that it failed, and tries again', async () => {
    host('', 500);
    show('flaky.txt', 'text/plain');
    expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t load this.');
    host('here it is');
    await userEvent.setup().click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(document.querySelector('pre')).toHaveTextContent('here it is'));
  });
});

describe('the picture viewer', () => {
  function Page({ onKey }: { onKey: (key: string) => void }) {
    const [image, setImage] = useState<{ src: string; alt: string } | null>(null);
    return (
      <LocaleProvider>
        <div onKeyDown={event => onKey(event.key)}>
          <button type="button" onClick={() => setImage({ src: '/api/a.png', alt: 'a.png' })}>Open</button>
          <ImageLightbox image={image} onClose={() => setImage(null)} />
        </div>
      </LocaleProvider>
    );
  }

  it('takes the focus, keeps Tab and its keys inside, and gives the focus back', async () => {
    const user = userEvent.setup();
    const onKey = vi.fn();
    const underneath = vi.fn();
    document.addEventListener('keydown', underneath);
    render(<Page onKey={onKey} />);
    await user.click(screen.getByRole('button', { name: 'Open' }));
    expect(screen.getByRole('dialog', { name: 'a.png' })).toHaveFocus();
    // One picture alone: no arrows.
    expect(screen.queryByRole('button', { name: 'Next image' })).toBeNull();
    await user.tab();
    expect(screen.getByRole('button', { name: 'Close' })).toHaveFocus();
    await user.tab();
    expect(screen.getByRole('button', { name: 'Close' })).toHaveFocus();
    underneath.mockClear();
    onKey.mockClear();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(underneath).not.toHaveBeenCalled();
    expect(onKey).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Open' })).toHaveFocus();
    // The same when the focus fell out of it: Escape is still the viewer's alone.
    await user.keyboard('{Enter}');
    (document.activeElement as HTMLElement).blur();
    underneath.mockClear();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(underneath).not.toHaveBeenCalled();
    document.removeEventListener('keydown', underneath);
  });

  it('says when the picture can not be shown, and still closes with a click beside it', async () => {
    const user = userEvent.setup();
    render(<Page onKey={() => undefined} />);
    await user.click(screen.getByRole('button', { name: 'Open' }));
    fireEvent.error(screen.getByRole('img', { name: 'a.png' }));
    expect(screen.getByRole('status')).toHaveTextContent('This image can’t be shown.');
    await user.click(screen.getByRole('status'));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    act(() => screen.getByRole('dialog').click());
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
