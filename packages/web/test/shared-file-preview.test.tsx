/**
 * v0.8.4: a file sent in a conversation, in Preview: a picture, a text that can
 * be read, "no preview", and "isn't there any more"; since v0.8.5 a PDF, code
 * and a drawing, and a download that asks first. And the picture viewer: it
 * takes the focus, gives it back, and keeps its keys to itself.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ImageLightbox } from '../src/components/ImageLightbox.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { AttachmentPreviewView } from '../src/panels8/preview-routing.js';
import { PREVIEW_TEXT_BYTES, previewKind } from '../src/panels8/shared-file.js';

vi.mock('../src/editor/CodeEditor.js', () => ({
  CodeEditor: ({ value, path, readOnly }: { value: string; path: string; readOnly?: boolean }) => <pre data-testid="code-editor" data-path={path} data-readonly={readOnly}>{value}</pre>,
}));

function host(body: BodyInit | null, status = 200, headers: Record<string, string> = {}) {
  const calls: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => { calls.push(`${init.method ?? 'GET'} ${url}`); return new Response(init.method === 'HEAD' ? null : body, { status, headers }); }));
  return calls;
}
const show = (name: string, type?: string, url = `/api/pa/channels/build/attachments/${name}`) =>
  render(<LocaleProvider><AttachmentPreviewView name={name} url={url} {...(type ? { type } : {})} /></LocaleProvider>);
afterEach(() => { vi.unstubAllGlobals(); });

describe('Preview of a sent file', () => {
  it('goes by the type and the name', () => {
    expect([['a.png', ''], ['a', 'image/webp'], ['notes.md', 'text/plain; charset=utf-8'], ['a.csv', ''], ['run', 'text/x-log'], ['a.json', 'application/json'], ['a.ts', 'video/mp2t'], ['a.html', 'text/html'], ['a.svg', 'text/plain; charset=utf-8'], ['a', 'image/svg+xml'], ['a.zip', 'application/zip'], ['a.pdf', ''], ['a', 'application/pdf'], ['a', '']]
      .map(([name, type]) => previewKind(name!, type!))).toEqual(['image', 'image', 'markdown', 'text', 'text', 'code', 'code', 'code', 'svg', 'svg', 'none', 'pdf', 'pdf', 'none']);
  });

  it('draws a picture without reading it here, as before', () => {
    const calls = host(null);
    show('crane.png');
    expect(screen.getByRole('img', { name: 'crane.png' })).toHaveAttribute('src', '/api/pa/channels/build/attachments/crane.png');
    expect(screen.getByRole('button', { name: 'Open in browser' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Download' })).toBeInTheDocument();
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
    const calls = host(new Uint8Array([80, 75, 0, 4]), 200, { 'content-type': 'application/zip', 'content-length': '2048' });
    const zip = show('all.zip', 'application/zip');
    expect(screen.getByTestId('preview-attachment-none')).toHaveTextContent('There’s no preview for this kind of file.');
    // Its content isn't read; only whether it is there, and how large.
    await waitFor(() => expect(screen.getByTestId('preview-attachment-none')).toHaveTextContent('all.zipZIP · 2.0 KB'));
    expect(calls).toEqual(['HEAD /api/pa/channels/build/attachments/all.zip']);
    expect(screen.getAllByRole('button', { name: 'Download' })).toHaveLength(2);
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
    expect(screen.queryByRole('button', { name: 'Download' })).toBeNull();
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

describe('what Preview can read since v0.8.5', () => {
  const pdf = '%PDF-1.4\n%%EOF';
  let shown: Array<Blob>;
  const viewer = (there: boolean) => {
    shown = [];
    vi.stubGlobal('navigator', Object.create(navigator, { pdfViewerEnabled: { value: there } }));
    // jsdom has neither.
    const revoke = vi.fn();
    Object.assign(URL, { createObjectURL: (blob: Blob) => `blob:gian/${shown.push(blob)}`, revokeObjectURL: revoke });
    return revoke;
  };
  afterEach(() => { Reflect.deleteProperty(URL, 'createObjectURL'); Reflect.deleteProperty(URL, 'revokeObjectURL'); });

  it('gives a PDF to the browser’s viewer as bytes, without its bar, and takes them back', async () => {
    const revoke = viewer(true);
    const calls = host(pdf);
    const page = show('invoice.pdf');
    const frame = await screen.findByTitle('invoice.pdf');
    // Never the Host's address: that is an answer to save.
    expect(frame).toHaveAttribute('src', 'blob:gian/1#toolbar=0&navpanes=0');
    expect(shown[0]!.type).toBe('application/pdf');
    expect(calls).toEqual(['GET /api/pa/channels/build/attachments/invoice.pdf']);
    expect(revoke).not.toHaveBeenCalled();
    page.unmount();
    expect(revoke).toHaveBeenCalledWith('blob:gian/1');
  });

  it('gives it nothing that only calls itself a PDF', async () => {
    viewer(true);
    host('<!doctype html><script>parent.hit = 1</script>');
    show('invoice.pdf', 'application/pdf');
    expect(await screen.findByTestId('preview-attachment-none')).toHaveTextContent('invoice.pdfPDF');
    expect(document.querySelector('iframe')).toBeNull();
    expect(shown).toEqual([]);
  });

  it('leaves a PDF where the browser would save it', async () => {
    viewer(false);
    const calls = host(pdf);
    show('invoice.pdf');
    expect(screen.getByTestId('preview-attachment-none')).toBeInTheDocument();
    await waitFor(() => expect(calls).toEqual(['HEAD /api/pa/channels/build/attachments/invoice.pdf']));
    expect(shown).toEqual([]);
  });

  it('shows code as in a file’s own tab, and a page as its code', async () => {
    host('export const a = 1;\n');
    const code = show('a.ts');
    expect(await screen.findByTestId('code-editor')).toHaveTextContent('export const a = 1;');
    expect(screen.getByTestId('code-editor')).toHaveAttribute('data-path', 'a.ts');
    expect(screen.getByTestId('code-editor')).toHaveAttribute('data-readonly', 'true');
    code.unmount();
    host('<h1>Hello</h1><script>window.hit = 1</script>');
    show('page.html', 'text/html');
    expect(await screen.findByTestId('code-editor')).toHaveTextContent('<h1>Hello</h1><script>window.hit = 1</script>');
    expect(screen.queryByRole('heading', { name: 'Hello' })).toBeNull();
    expect(document.querySelector('iframe')).toBeNull();
  });

  it('draws a drawing as a picture, and has no page of its own for it', async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" onload="hit()"><script>hit()</script></svg>';
    host(svg, 200, { 'content-type': 'text/plain; charset=utf-8' });
    show('logo.svg');
    const picture = await screen.findByRole('img', { name: 'logo.svg' });
    expect(picture).toHaveAttribute('src', `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`);
    expect(document.querySelector('svg script')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Open in browser' })).toBeNull();
    fireEvent.error(picture);
    expect(await screen.findByTestId('preview-attachment-none')).toHaveTextContent('logo.svgSVG');
  });

  it('asks the Host what a file is that has no ending', async () => {
    const calls = host('one\ntwo', 200, { 'content-type': 'text/plain; charset=utf-8' });
    const list = show('CHECKLIST');
    await waitFor(() => expect(document.querySelector('.p8-attachment-text pre')).toHaveTextContent('one two'));
    expect(calls).toEqual(['HEAD /api/pa/channels/build/attachments/CHECKLIST', 'GET /api/pa/channels/build/attachments/CHECKLIST']);
    list.unmount();
    const other = host('', 200, { 'content-type': 'application/octet-stream', 'content-length': '11' });
    show('blob');
    expect(await screen.findByTestId('preview-attachment-none')).toHaveTextContent('blobFile · 11 B');
    // Once is enough.
    expect(other).toEqual(['HEAD /api/pa/channels/build/attachments/blob']);
  });

  it('says what a picture is that can not be drawn', async () => {
    host('', 200, { 'content-type': 'image/heic', 'content-length': '212' });
    show('photo.heic', 'image/heic');
    fireEvent.error(screen.getByRole('img', { name: 'photo.heic' }));
    await waitFor(() => expect(screen.getByTestId('preview-attachment-none')).toHaveTextContent('photo.heicHEIC · 212 B'));
  });

  it('downloads only what is still there, once', async () => {
    const user = userEvent.setup();
    const saved: string[] = [];
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) { saved.push(`${this.getAttribute('href')} ${this.download}`); });
    const calls = host('# Plan');
    show('plan.md');
    await screen.findByRole('heading', { name: 'Plan' });
    await user.click(screen.getByRole('button', { name: 'Download' }));
    await waitFor(() => expect(saved).toEqual(['/api/pa/channels/build/attachments/plan.md?download=1 plan.md']));
    expect(calls).toEqual(['GET /api/pa/channels/build/attachments/plan.md', 'HEAD /api/pa/channels/build/attachments/plan.md']);
    // It was deleted while it is open here: no error page is saved, and the page says so.
    host('{}', 404);
    await user.click(screen.getByRole('button', { name: 'Download' }));
    expect(await screen.findByTestId('preview-attachment-gone')).toBeInTheDocument();
    expect(saved).toHaveLength(1);
    click.mockRestore();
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
