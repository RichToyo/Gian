// The IM composer (bot DM, channel, thread): five inputs — Markdown text,
// images (picked, dropped, pasted), clipboard screenshots, large pastes
// folded into a chip, local paths — sent in the shape Worker sessions take
// (items localImage/localFile, context items pastedText/file/folder, a
// composer document), and the same chips on the sent message.
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../src/i18n/index.js';
import { ImageZoomContext } from '@gian/chat-ui';
import { ImageLightbox, type ZoomImage } from '../src/components/ImageLightbox.js';
import { ConversationStore } from '../src/conversations/conversation-store.js';
import { ConversationView, type RightPane } from '../src/conversations/ConversationView.js';
import { fixtureConversations, type FixtureConversations } from '../src/conversations/fixture-conversations.js';
import { clearScopeMemory, scopeKey, writeDraft } from '../src/conversations/scope-memory.js';
import type { ConversationOwnerSend } from '../src/conversations/shared-types.js';
import type { ImUploader } from '../src/im-composer/ImComposer.js';
import {
  buildPayload, classifyPaste, NO_PARTS, ownerSendFields, parentFolder, pastePreview, pastedPaths, pathItem, screenshotName, type ImParts,
} from '../src/im-composer/model.js';
import { clearSent } from '../src/im-composer/sent.js';
import { press, sendInline, typeInlineComposer } from './inline-composer-test-utils.js';

beforeAll(() => {
  Element.prototype.scrollIntoView ??= function scrollIntoView() {};
  URL.createObjectURL ??= () => 'blob:preview';
  URL.revokeObjectURL ??= () => {};
});
afterEach(() => { clearScopeMemory(); clearSent(); delete (window as { gianDesktop?: unknown }).gianDesktop; });

const longText = Array.from({ length: 12 }, (_, i) => `line ${i + 1}: const value${i} = compute(${i});`).join('\n');

describe('the draft model', () => {
  it('keeps a short paste as text, folds a long one, turns absolute paths into chips, and stores a huge one', () => {
    expect(classifyPaste('hello', NO_PARTS)).toEqual({ kind: 'inline' });
    const fold = classifyPaste(longText, NO_PARTS);
    expect(fold).toMatchObject({ kind: 'fold', item: { type: 'pastedText', text: longText, lineCount: 12 } });
    const paths = classifyPaste('/Users/me/acme-web/src/cart.ts\n"/Users/me/acme-web/docs/"', NO_PARTS);
    expect(paths.kind === 'paths' && paths.paths.map(item => [item.type, item.name, item.path])).toEqual([
      ['file', 'cart.ts', '/Users/me/acme-web/src/cart.ts'], ['folder', 'docs', '/Users/me/acme-web/docs'],
    ]);
    // A path already attached is not added twice.
    const parts: ImParts = { ...NO_PARTS, paths: [pathItem('/Users/me/acme-web/src/cart.ts')] };
    expect(classifyPaste('/Users/me/acme-web/src/cart.ts', parts)).toEqual({ kind: 'paths', paths: [] });
    // Over the pasted-text cap: a text attachment for the session store.
    const huge = classifyPaste('x'.repeat(70 * 1024), NO_PARTS);
    expect(huge).toMatchObject({ kind: 'store', paste: { lineCount: 1, byteSize: 70 * 1024 } });
    expect(huge.kind === 'store' && [huge.file.name.replace(/\d+/, 'N'), huge.file.type, huge.file.size]).toEqual(['pasted-text-N.txt', 'text/plain', 70 * 1024]);
    expect(pastedPaths('see /Users/me/file')).toBeNull();
  });

  it('names screenshots, previews pastes and shortens parent folders', () => {
    const at = new Date(2026, 11, 9, 14, 5, 7);
    expect(screenshotName(at, new Set())).toBe('Screenshot 2026-12-09 at 14.05.07.png');
    expect(screenshotName(at, new Set(['Screenshot 2026-12-09 at 14.05.07.jpg']), 'image/jpeg')).toBe('Screenshot 2026-12-09 at 14.05.07 (2).jpg');
    expect(screenshotName(at, new Set(['Screenshot 2026-12-09 at 14.05.07.png']))).toBe('Screenshot 2026-12-09 at 14.05.07 (2).png');
    const fold = classifyPaste(`\n\n  ${longText}`, NO_PARTS);
    expect(fold.kind === 'fold' && pastePreview(fold.item)).toBe('line 1: const value0 = compute(0);');
    expect(parentFolder('/Users/me/acme-web/src/cart.ts')).toBe('…/acme-web/src');
    expect(parentFolder('/Users/me/notes.md')).toBe('/Users/me');
    expect(parentFolder('/notes.md')).toBe('/');
  });

  it('builds the Worker-session payload and maps it to the owner send contract', () => {
    const fold = classifyPaste(longText, NO_PARTS);
    if (fold.kind !== 'fold') throw new Error('expected a fold');
    const parts: ImParts = {
      uploads: [
        { id: 'img', kind: 'image', source: 'screenshot', name: 'Screenshot.png', mime: 'image/png', size: 10, previewUrl: null, state: 'ready', path: '/store/shot.png', error: null },
        { id: 'doc', kind: 'file', source: 'drop', name: 'notes.pdf', mime: 'application/pdf', size: 20, previewUrl: null, state: 'ready', path: '/store/notes.pdf', error: null },
      ],
      pastes: [fold.item],
      paths: [{ type: 'file', id: 'path', path: '/Users/me/a.ts', name: 'a.ts' }],
    };
    const payload = buildPayload('Look **here**', parts);
    expect(payload.items).toEqual([
      { type: 'localImage', path: '/store/shot.png', name: 'Screenshot.png', mime: 'image/png', size: 10 },
      { type: 'localFile', path: '/store/notes.pdf', name: 'notes.pdf', mime: 'application/pdf', size: 20 },
    ]);
    expect(payload.context_items.map(item => item.type)).toEqual(['pastedText', 'file']);
    expect(payload.composer_document.segments).toEqual([
      { type: 'text', text: 'Look **here**' },
      { type: 'reference', id: 'img', referenceType: 'attachment', label: 'image1' },
      { type: 'reference', id: 'doc', referenceType: 'attachment', label: 'notes.pdf' },
      { type: 'reference', id: fold.item.id, referenceType: 'context', label: 'Pasted text (12 lines)' },
      { type: 'reference', id: 'path', referenceType: 'context', label: 'a.ts', kind: 'file' },
    ]);
    // U2: context_items and the composer document whenever there are chips.
    expect(ownerSendFields(payload)).toEqual({ items: payload.items, context_items: payload.context_items, composer_document: payload.composer_document });
    expect(ownerSendFields(buildPayload('just text', NO_PARTS))).toEqual({});
  });
});

const sends = (adapter: FixtureConversations) =>
  adapter.writes.filter(write => write.op === 'send').map(write => write.input as ConversationOwnerSend);

function View({ store, channelId, upload, initialPane = null }: { store: ConversationStore; channelId: string; upload: ImUploader | null; initialPane?: RightPane }) {
  const [pane, setPane] = useState<RightPane>(initialPane);
  const [zoomImage, setZoomImage] = useState<ZoomImage | null>(null);
  return (
    <LocaleProvider>
      <ImageZoomContext.Provider value={(src, alt) => setZoomImage({ src, alt })}>
        <ConversationView store={store} channelId={channelId} bots={new Map()} pane={pane} onPane={setPane} onOpenWorker={() => undefined} upload={upload} />
        <ImageLightbox image={zoomImage} onClose={() => setZoomImage(null)} />
      </ImageZoomContext.Provider>
    </LocaleProvider>
  );
}

function uploader() {
  const calls: string[] = [];
  let fail = false;
  const upload = vi.fn<ImUploader>(async file => {
    calls.push(file.name);
    if (fail) throw new Error('Disk full');
    return { path: `/store/${file.name}`, name: file.name, mime: file.type, size: file.size };
  });
  return { upload, calls, failNext: () => { fail = true; } };
}

async function setup({ channelId = 'build', upload = uploader().upload as ImUploader | null, pane = null as RightPane } = {}) {
  const adapter = fixtureConversations();
  const store = new ConversationStore(adapter);
  await act(async () => { await store.loadDirectory(); });
  render(<View store={store} channelId={channelId} upload={upload} initialPane={pane} />);
  await screen.findByTestId('timeline');
  return { adapter, store, user: userEvent.setup() };
}

const png = (name: string) => new File([new Uint8Array([137, 80, 78, 71])], name, { type: 'image/png' });
const paste = (target: HTMLElement, data: { files?: File[]; text?: string }) => fireEvent.paste(target, {
  clipboardData: {
    items: (data.files ?? []).map(file => ({ kind: 'file', type: file.type, getAsFile: () => file })),
    getData: (type: string) => (type === 'text/plain' ? data.text ?? '' : ''),
  },
});

describe('the channel composer', () => {
  it('has what you write with and "+": no model, thinking or approval', async () => {
    await setup();
    const form = screen.getByTestId('main-composer');
    expect(within(form).getAllByRole('textbox')).toHaveLength(1);
    expect(within(form).getAllByRole('button').map(button => button.getAttribute('aria-label'))).toEqual(['Add files and more', 'Show formatting', 'Emoji', 'Mention a bot', 'Send']);
    expect(within(form).queryByText(/model|thinking|approval/i)).toBeNull();
  });

  it('previews a pasted image, closes by Escape, close button, and backdrop, and removes without previewing', async () => {
    const { user } = await setup();
    const form = screen.getByTestId('main-composer');
    paste(within(form).getByRole('textbox'), { files: [png('image.png')] });
    const open = await within(form).findByRole('button', { name: /^Open Screenshot / });
    const name = open.getAttribute('aria-label')!.replace(/^Open /, '');

    await user.click(open);
    const dialog = screen.getByRole('dialog', { name });
    expect(dialog.parentElement).toBe(document.body);
    expect(within(dialog).getByRole('img', { name })).toHaveAttribute('src', 'blob:preview');
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();

    await user.click(open);
    await user.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).toBeNull();

    await user.click(open);
    await user.click(screen.getByRole('dialog', { name }));
    expect(screen.queryByRole('dialog')).toBeNull();

    await user.click(within(form).getByRole('button', { name: `Remove ${name}` }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(within(form).queryByRole('button', { name: /^Open Screenshot / })).toBeNull();
    expect(within(form).queryByTestId('main-composer-chips')).toBeNull();
  });

  it('does not open the image lightbox for a non-image attachment', async () => {
    const { user } = await setup();
    const form = screen.getByTestId('main-composer');
    paste(within(form).getByRole('textbox'), { text: '/Users/me/notes.pdf' });
    await user.click(within(form).getByText('notes.pdf'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(within(form).queryByRole('button', { name: 'Open notes.pdf' })).toBeNull();
  });

  it('pastes a screenshot and an image, folds a long paste, adds pasted paths, and sends them in the Worker shape', async () => {
    const { upload, calls } = uploader();
    const { adapter, user } = await setup({ upload });
    const form = screen.getByTestId('main-composer');
    const box = within(form).getByRole('textbox');
    paste(box, { files: [png('image.png')] });
    paste(box, { files: [png('diagram.png')] });
    paste(box, { text: longText });
    paste(box, { text: '/Users/me/acme-web/src/cart.ts\n/Users/me/acme-web/docs/' });
    typeInlineComposer(box, 'Please look');
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[0]).toMatch(/^Screenshot \d{4}-\d\d-\d\d at \d\d\.\d\d\.\d\d\.png$/);
    expect(calls[1]).toBe('diagram.png');
    const chips = within(form).getByTestId('main-composer-chips');
    expect(within(chips).getByText('Screenshot')).toBeInTheDocument();
    expect(within(chips).getByText('line 1: const value0 = compute(0);')).toBeInTheDocument();
    expect(within(chips).getByText('12 lines · 426 B')).toBeInTheDocument();
    const cart = within(chips).getByText('cart.ts').closest('.imc-card')!;
    expect(cart).toHaveAttribute('data-tip', '/Users/me/acme-web/src/cart.ts');
    expect(cart).toHaveTextContent('…/acme-web/src');
    await waitFor(() => expect(within(form).getByRole('button', { name: 'Send' })).toBeEnabled());
    await user.click(within(form).getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(sends(adapter)).toHaveLength(1));
    const sent = sends(adapter)[0]!;
    expect(sent).toMatchObject({ action: 'post', text: 'Please look' });
    expect(sent.items?.map(item => item.type)).toEqual(['localImage', 'localImage']);
    expect(sent.items?.map(item => 'path' in item && item.path)).toEqual([`/store/${calls[0]}`, '/store/diagram.png']);
    expect(sent.context_items?.map(item => item.type)).toEqual(['pastedText', 'file', 'folder']);
    expect(sent.contextItems).toBeUndefined();
    expect(sent.composer_document?.segments[0]).toEqual({ type: 'text', text: 'Please look' });
    // The box is empty again, and the sent message shows the same chips.
    await waitFor(() => expect(within(screen.getByTestId('main-composer')).queryByTestId('main-composer-chips')).toBeNull());
    await waitFor(() => expect(document.querySelector('[data-testid^="attachments-sent-"]')).not.toBeNull());
    const shown = document.querySelector<HTMLElement>('[data-testid^="attachments-sent-"]')!;
    expect(shown.querySelectorAll('img')).toHaveLength(2);
    expect(within(shown).getByText('Screenshot')).toBeInTheDocument();
    expect(within(shown).getByText('cart.ts')).toBeInTheDocument();
    expect(within(shown).getByText('docs')).toBeInTheDocument();
    expect(within(shown).getByText('line 1: const value0 = compute(0);')).toBeInTheDocument();
    expect(within(shown).queryByRole('button', { name: /Remove/ })).toBeNull();
  });

  it('expands a folded paste in place and removes chips', async () => {
    const { user } = await setup();
    const form = screen.getByTestId('main-composer');
    paste(within(form).getByRole('textbox'), { text: longText });
    const chip = within(form).getByText('line 1: const value0 = compute(0);').closest('.imc-paste') as HTMLElement;
    const toggle = within(chip).getByRole('button', { expanded: false });
    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(chip.querySelector('pre')).toHaveTextContent('line 12: const value11 = compute(11);');
    await user.click(within(chip).getByRole('button', { name: 'Remove Pasted text' }));
    expect(within(form).queryByTestId('main-composer-chips')).toBeNull();
    expect(within(form).getByRole('button', { name: 'Send' })).toBeDisabled();
  });

  it('in a plain browser: a picture with no Host path uploads; another file asks for its path', async () => {
    const { upload, calls } = uploader();
    await setup({ upload });
    const form = screen.getByTestId('main-composer');
    expect(within(form).getByRole('button', { name: 'Add files and more' })).toBeEnabled();
    fireEvent.change(within(form).getByTestId('main-composer-file-input'), { target: { files: [png('phone-photo.png')] } });
    // Anywhere on the pane, not only on the box.
    fireEvent.drop(screen.getByTestId('timeline'), { dataTransfer: { types: ['Files'], files: [new File(['boom'], 'build.log', { type: 'text/plain' }), png('dropped.png')] } });
    expect(within(form).getByText(/^Files go by their place on disk/)).toHaveAttribute('role', 'status');
    await waitFor(() => expect(calls).toEqual(['phone-photo.png', 'dropped.png']));
    expect(within(form).queryByText('build.log')).toBeNull();
  });

  it('shows a picture of a kept draft from where it was uploaded to, not one that only has a place on disk (v0.8.5)', async () => {
    const kept = (id: string, source: 'paste' | 'drop') => ({ id, kind: 'image' as const, source, name: `${id}.png`, mime: 'image/png', size: 4, previewUrl: null, state: 'ready' as const, path: `/store/${id}.png`, error: null });
    writeDraft(scopeKey('build', null), { text: '', also: false, key: null, mentionedBotIds: [], parts: { ...NO_PARTS, uploads: [kept('stored', 'paste'), kept('on-disk', 'drop')] } });
    const { user } = await setup({ upload: Object.assign(uploader().upload, { urlOf: (path: string) => `/api/sessions/s1/attachments/${path.split('/').pop()}` }) });
    const form = screen.getByTestId('main-composer');
    expect([...form.querySelectorAll('.imc-tile img')].map(image => image.getAttribute('src'))).toEqual(['/api/sessions/s1/attachments/stored.png']);
    await user.click(within(form).getByRole('button', { name: 'Open stored.png' }));
    expect(screen.getByRole('dialog').querySelector('img')).toHaveAttribute('src', '/api/sessions/s1/attachments/stored.png');
  });

  it('holds the send while an upload runs and shows a failed upload on its chip', async () => {
    const { upload, failNext } = uploader();
    failNext();
    const { user } = await setup({ upload });
    const form = screen.getByTestId('main-composer');
    typeInlineComposer(within(form).getByRole('textbox'), 'with a picture');
    paste(within(form).getByRole('textbox'), { files: [png('broken.png')] });
    await waitFor(() => expect(form.querySelector('.imc-tile')).toHaveAttribute('data-state', 'failed'));
    expect(within(form).getByRole('button', { name: 'Send' })).toBeDisabled();
    await user.click(within(form).getByRole('button', { name: 'Remove broken.png' }));
    expect(within(form).getByRole('button', { name: 'Send' })).toBeEnabled();
  });

  it('a group channel (no bot session) stores a pasted picture in its own Host store and sends its path (0.7.7)', async () => {
    const posted: Array<{ url: string; file: File }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      const file = (init.body as FormData).get('file') as File;
      posted.push({ url, file });
      return new Response(JSON.stringify({ id: 'a1', ref: 'a1', path: '/store/channel/x.png', name: file.name, size: file.size, mime: file.type }),
        { status: 200, headers: { 'Content-Type': 'application/json' } });
    }));
    try {
      const { adapter, user } = await setup({ upload: null });
      const form = screen.getByTestId('main-composer');
      paste(within(form).getByRole('textbox'), { files: [png('x.png')] });
      await waitFor(() => expect(posted).toHaveLength(1));
      expect(posted[0]!.url).toBe('/api/pa/channels/build/attachments');
      // Paths need no upload: they go as they are, never copied.
      paste(within(form).getByRole('textbox'), { text: '/Users/me/a.ts' });
      expect(within(form).getByText('a.ts')).toBeInTheDocument();
      await waitFor(() => expect(within(form).getByRole('button', { name: 'Send' })).toBeEnabled());
      await user.click(within(form).getByRole('button', { name: 'Send' }));
      await waitFor(() => expect(sends(adapter)).toHaveLength(1));
      const sent = sends(adapter)[0]!;
      expect(sent.items?.map(item => [item.type, 'path' in item ? item.path : null])).toEqual([['localImage', '/store/channel/x.png']]);
      expect(sent.context_items?.map(item => [item.type, 'path' in item ? item.path : null])).toEqual([['file', '/Users/me/a.ts']]);
      expect(posted).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('clears text and attachments immediately without clearing newer typing', async () => {
    const { adapter, user } = await setup();
    let finish!: () => void;
    const send = adapter.send.bind(adapter);
    adapter.send = async input => {
      await new Promise<void>(resolve => { finish = resolve; });
      return send(input);
    };
    const form = screen.getByTestId('main-composer');
    const box = within(form).getByRole('textbox');
    typeInlineComposer(box, 'first message');
    paste(box, { text: longText });
    await user.click(within(form).getByRole('button', { name: 'Send' }));
    expect(box.textContent).toBe('');
    expect(within(form).queryByTestId('main-composer-chips')).toBeNull();
    typeInlineComposer(box, 'next draft');
    finish();
    await waitFor(() => expect(sends(adapter)).toHaveLength(1));
    expect(box.textContent).toBe('next draft');
  });

  it('restores the exact submitted snapshot when an optimistic send fails', async () => {
    const { adapter, user } = await setup();
    let fail!: (error: Error) => void;
    adapter.send = () => new Promise((_, reject) => { fail = reject; });
    const form = screen.getByTestId('main-composer');
    const box = within(form).getByRole('textbox');
    typeInlineComposer(box, 'restore me');
    paste(box, { text: longText });
    await user.click(within(form).getByRole('button', { name: 'Send' }));
    expect(box.textContent).toBe('');
    expect(within(form).queryByTestId('main-composer-chips')).toBeNull();
    fail(new Error('offline'));
    await screen.findByTestId('main-retry');
    expect(box.textContent).toBe('restore me');
    expect(within(form).getByText('12 lines · 426 B')).toBeInTheDocument();
  });

  it('a retry after a failed send reuses the client key; a new chip is a new send', async () => {
    const { adapter, user } = await setup();
    const send = adapter.send.bind(adapter);
    const keys: string[] = [];
    let failures = 2;
    adapter.send = async input => { keys.push(input.clientKey); if (failures-- > 0) throw new Error('offline'); return send(input); };
    const form = screen.getByTestId('main-composer');
    paste(within(form).getByRole('textbox'), { text: longText });
    await user.click(within(form).getByRole('button', { name: 'Send' }));
    await user.click(await screen.findByTestId('main-retry'));
    await waitFor(() => expect(keys).toHaveLength(2));
    await screen.findByTestId('main-retry');
    expect(keys[1]).toBe(keys[0]);
    // Another chip: another send (the retry goes, Send takes a new key).
    paste(within(form).getByRole('textbox'), { text: '/Users/me/a.ts' });
    expect(screen.queryByTestId('main-retry')).toBeNull();
    await user.click(within(form).getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(keys).toHaveLength(3));
    expect(keys[2]).not.toBe(keys[0]);
    expect(sends(adapter)).toHaveLength(1);
  });
});

describe('the thread composer', () => {
  it('has the same inputs and sends a reply with its chips and Also send', async () => {
    const { upload, calls } = uploader();
    const { adapter, user } = await setup({ upload, pane: { kind: 'thread', rootId: 'question' } });
    const form = await screen.findByTestId('thread-composer');
    expect(within(form).getAllByRole('button').map(button => button.getAttribute('aria-label'))).toEqual(['Add files and more', 'Show formatting', 'Emoji', 'Mention a bot', 'Send reply']);
    const box = within(form).getByRole('textbox');
    paste(box, { files: [png('image.png')] });
    paste(box, { text: longText });
    paste(box, { text: '/Users/me/acme-web/src/cart.ts' });
    typeInlineComposer(box, 'Here');
    await user.click(within(form).getByTestId('also-send'));
    await waitFor(() => expect(calls).toHaveLength(1));
    await waitFor(() => expect(within(form).getByRole('button', { name: 'Send reply' })).toBeEnabled());
    await user.click(within(form).getByRole('button', { name: 'Send reply' }));
    await waitFor(() => expect(sends(adapter)).toHaveLength(1));
    expect(sends(adapter)[0]).toMatchObject({ action: 'reply', rootId: 'question', text: 'Here', alsoSend: true });
    expect(sends(adapter)[0]!.items?.map(item => item.type)).toEqual(['localImage']);
    expect(sends(adapter)[0]!.context_items?.map(item => item.type)).toEqual(['pastedText', 'file']);
    expect(sends(adapter)[0]!.composer_document?.segments.filter(segment => segment.type === 'reference')).toHaveLength(3);
  });
});

describe('the composer of a conversation with a bot', () => {
  it('takes everything a channel takes, and sends it with its client key', async () => {
    const { upload, calls } = uploader();
    const { adapter } = await setup({ upload, channelId: 'inbox-dm' });
    const form = screen.getByTestId('main-composer');
    const box = within(form).getByRole('textbox', { name: 'Message Inbox' });
    expect(within(form).queryByText(/model|thinking|approval/i)).toBeNull();
    paste(box, { files: [png('image.png')] });
    paste(box, { text: longText });
    paste(box, { text: '/Users/me/notes.md' });
    await waitFor(() => expect(calls).toHaveLength(1));
    typeInlineComposer(box, 'Hello');
    await waitFor(() => expect(within(form).getByRole('button', { name: 'Send' })).toBeEnabled());
    act(() => press(box, 'Enter'));
    await waitFor(() => expect(sends(adapter)).toHaveLength(1));
    const sent = sends(adapter)[0]!;
    expect(sent).toMatchObject({ action: 'post', text: 'Hello', clientKey: expect.stringMatching(/^web-/) });
    expect(sent.items?.map(item => [item.type, 'path' in item ? item.path : null])).toEqual([['localImage', `/store/${calls[0]}`]]);
    expect(sent.context_items?.map(item => item.type)).toEqual(['pastedText', 'file']);
    expect(sent.composer_document?.segments).toHaveLength(4);
  });

  it('a text-only message sends no chip fields', async () => {
    const { adapter } = await setup({ channelId: 'inbox-dm' });
    sendInline(screen.getByTestId('main-composer-input'), 'Hi');
    await waitFor(() => expect(sends(adapter)).toHaveLength(1));
    expect(sends(adapter)[0]).toMatchObject({ text: 'Hi' });
    expect(Object.keys(sends(adapter)[0]!)).not.toEqual(expect.arrayContaining(['items']));
    expect(sends(adapter)[0]!.context_items ?? null).toBeNull();
    expect(sends(adapter)[0]!.composer_document ?? null).toBeNull();
  });
});

describe('on the wire and where uploads go', () => {
  it('posts the chips with the registered owner send (items, context_items, composer_document)', async () => {
    const { httpConversations } = await import('../src/conversations/conversations-http.js');
    const { fixtureHost } = await import('./fixtures/conversation-host.js');
    const { mockFetch } = await import('./setup.js');
    const { ownerPost } = await import('../src/conversations/thread-model.js');
    const host = fixtureHost();
    mockFetch(host.fn);
    const fold = classifyPaste(longText, NO_PARTS);
    if (fold.kind !== 'fold') throw new Error('expected a fold');
    const parts: ImParts = {
      uploads: [{ id: 'i', kind: 'image', source: 'paste', name: 'a.png', mime: 'image/png', size: 4, previewUrl: null, state: 'ready', path: '/store/a.png', error: null }],
      pastes: [fold.item], paths: [pathItem('/Users/me/a.ts')],
    };
    await httpConversations().send(ownerPost({ channelId: 'build', epoch: 'epoch-1', text: 'hi', clientKey: 'k1', ...ownerSendFields(buildPayload('hi', parts)) }));
    const call = host.calls.find(item => item.method === 'POST' && item.url === '/api/pa/channels/build/messages')!;
    expect(call.body).toMatchObject({ text: 'hi', clientKey: 'k1',
      items: [{ type: 'localImage', path: '/store/a.png', name: 'a.png', mime: 'image/png', size: 4 }],
      context_items: [{ type: 'pastedText', text: longText }, { type: 'file', path: '/Users/me/a.ts', name: 'a.ts' }],
      composer_document: { version: 1, segments: expect.arrayContaining([{ type: 'text', text: 'hi' }]) } });
    expect(call.body).not.toHaveProperty('contextItems');
  });

  it('a DM uploads into its bot’s session; a group channel has nowhere yet', async () => {
    const { dmUploadSession } = await import('../src/im-composer/uploaders.js');
    const bots = [{ id: 'inbox', sessionId: 'inbox-session' }, { id: 'review', sessionId: null }];
    expect(dmUploadSession({ kind: 'dm', members: [{ kind: 'owner', id: 'me' }, { kind: 'bot', id: 'inbox' }] }, bots)).toBe('inbox-session');
    expect(dmUploadSession({ kind: 'dm', members: [{ kind: 'bot', id: 'review' }] }, bots)).toBeNull();
    expect(dmUploadSession({ kind: 'group', members: [{ kind: 'bot', id: 'inbox' }] }, bots)).toBeNull();
    expect(dmUploadSession(null, bots)).toBeNull();
  });
});

describe('in the desktop app: by path, never a copy', () => {
  const desktop = (pick?: () => Promise<unknown>) => {
    // A clipboard screenshot ('image.png') and a file made in the page have no place on disk.
    const pathForFile = vi.fn((file: File) => (file.name === 'made-here.txt' || file.name === 'image.png' ? '' : `/Users/me/Desktop/${file.name}`));
    (window as unknown as { gianDesktop: unknown }).gianDesktop = { files: { pathForFile, ...(pick ? { pick } : {}) } };
    return pathForFile;
  };
  const dropItems = (entries: Array<{ file: File; folder?: boolean }>) => ({
    types: ['Files'],
    files: entries.map(entry => entry.file),
    items: entries.map(entry => ({ kind: 'file', type: entry.file.type, getAsFile: () => entry.file, webkitGetAsEntry: () => ({ isDirectory: entry.folder === true }) })),
  });

  it('forwards pictures, files and folders from the browser’s dialog, a drop and "+" by their absolute paths', async () => {
    desktop(async () => ({ rejected: ['socket'], paths: [
      { kind: 'folder', path: '/Users/me/acme/logs', name: 'logs', mime: null },
      { kind: 'file', path: '/Users/me/acme/notes.md', name: 'notes.md', mime: 'text/markdown' },
      { kind: 'file', path: '/Users/me/acme/chart.png', name: 'chart.png', mime: 'image/png' },
    ] }));
    const { upload, calls } = uploader();
    const { adapter, user } = await setup({ upload });
    const form = screen.getByTestId('main-composer');
    fireEvent.change(within(form).getByTestId('main-composer-file-input'), { target: { files: [png('mock.png')] } });
    const big = new File(['x'], 'recording.mov', { type: 'video/quicktime' });
    Object.defineProperty(big, 'size', { value: 900 * 1024 * 1024 });
    fireEvent.drop(form, { dataTransfer: dropItems([{ file: new File(['boom'], 'build.log', { type: 'text/plain' }) }, { file: big },
      { file: new File([''], 'assets', { type: '' }), folder: true }]) });
    await user.click(within(form).getByRole('button', { name: 'Add files and more' }));
    await waitFor(() => expect(within(form).getByText('notes.md')).toBeInTheDocument());
    expect(within(form).getByRole('status')).toHaveTextContent('Couldn’t add socket.');
    // Nothing was uploaded: everything is ready at once.
    expect(calls).toEqual([]);
    expect(within(form).getByText('assets').closest('.imc-card')).toHaveAttribute('data-tip', '/Users/me/Desktop/assets');
    expect(within(form).getByText('build.log').closest('.imc-card')).toHaveAttribute('data-tip', '/Users/me/Desktop/build.log');
    typeInlineComposer(within(form).getByRole('textbox'), 'All of it');
    await user.click(within(form).getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(sends(adapter)).toHaveLength(1));
    const sent = sends(adapter)[0]!;
    expect(sent.items).toEqual([
      { type: 'localImage', path: '/Users/me/Desktop/mock.png', name: 'mock.png', mime: 'image/png', size: 4 },
      { type: 'localImage', path: '/Users/me/acme/chart.png', name: 'chart.png', mime: 'image/png', size: 0 },
    ]);
    expect(sent.context_items?.map(item => [item.type, 'path' in item ? item.path : null])).toEqual([
      ['file', '/Users/me/Desktop/build.log'], ['file', '/Users/me/Desktop/recording.mov'], ['folder', '/Users/me/Desktop/assets'],
      ['folder', '/Users/me/acme/logs'], ['file', '/Users/me/acme/notes.md'],
    ]);
  });

  it('uploads only what has no path: a clipboard screenshot; a pasted file with a path goes by path', async () => {
    desktop();
    const { upload, calls } = uploader();
    await setup({ upload });
    const form = screen.getByTestId('main-composer');
    paste(within(form).getByRole('textbox'), { files: [png('image.png')] });
    paste(within(form).getByRole('textbox'), { files: [new File(['x'], 'copied.pdf', { type: 'application/pdf' })] });
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toMatch(/^Screenshot /);
    expect(within(form).getByText('copied.pdf').closest('.imc-card')).toHaveAttribute('data-tip', '/Users/me/Desktop/copied.pdf');
    // A file made in the page has no place on disk: not uploaded either.
    fireEvent.drop(form, { dataTransfer: dropItems([{ file: new File(['x'], 'made-here.txt', { type: 'text/plain' }) }]) });
    expect(within(form).getByRole('status')).toHaveTextContent('Files go by their place on disk');
    expect(calls).toHaveLength(1);
  });

  it('works in a group channel with nowhere to upload: paths need no upload', async () => {
    desktop();
    const { user } = await setup({ upload: null });
    const form = screen.getByTestId('main-composer');
    expect(within(form).getByRole('button', { name: 'Add files and more' })).toBeEnabled();
    fireEvent.change(within(form).getByTestId('main-composer-file-input'), { target: { files: [png('mock.png')] } });
    typeInlineComposer(within(form).getByRole('textbox'), 'see');
    expect(form.querySelector('.imc-tile')).toHaveAttribute('data-state', 'ready');
    expect(within(form).getByRole('button', { name: 'Send' })).toBeEnabled();
  });
});

describe('large pastes are text (never a file)', () => {
  const BIG = Array.from({ length: 4000 }, (_, i) => `2026-12-09 10:${String(i % 60).padStart(2, '0')} [sign] step ${i}: verifying the bundle`).join('\n');

  it('keeps a paste of 64 KB and under inline as pastedText', async () => {
    const { adapter, user } = await setup();
    const form = screen.getByTestId('main-composer');
    paste(within(form).getByRole('textbox'), { text: 'x'.repeat(60 * 1024) });
    expect(form.querySelector('.imc-paste .imc-card-meta')).toHaveTextContent(/^1 line · 60/);
    await user.click(within(form).getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(sends(adapter)).toHaveLength(1));
    expect(sends(adapter)[0]!.context_items?.map(item => item.type)).toEqual(['pastedText']);
    expect(sends(adapter)[0]!.items).toBeUndefined();
  });

  it('stores a 200 KB paste as a text attachment in the session store, shown as a paste chip (DM / channel view)', async () => {
    expect(new TextEncoder().encode(BIG).byteLength).toBeGreaterThan(190 * 1024);
    const stored: Array<{ name: string; type: string; text: string }> = [];
    const upload: ImUploader = async file => {
      const text = await new Promise<string>(done => { const reader = new FileReader(); reader.onload = () => done(String(reader.result)); reader.readAsText(file); });
      stored.push({ name: file.name, type: file.type, text });
      return { path: `/data/attachments/inbox-session/${file.name}`, name: file.name, mime: file.type, size: file.size };
    };
    const { adapter, user } = await setup({ upload });
    const form = screen.getByTestId('main-composer');
    paste(within(form).getByRole('textbox'), { text: BIG });
    await waitFor(() => expect(stored).toHaveLength(1));
    expect(stored[0]).toMatchObject({ type: 'text/plain', text: BIG });
    expect(stored[0]!.name).toMatch(/^pasted-text-\d+\.txt$/);
    // A paste chip with its first line and size — never a "file".
    const chip = form.querySelector('.imc-paste')!;
    expect(chip).toHaveTextContent('2026-12-09 10:00 [sign] step 0: verifying the bundle');
    expect(chip.querySelector('.imc-card-meta')).toHaveTextContent(/^4000 lines · 2\d\d(\.\d)? KB/);
    expect(within(form).queryByText(/pasted-text-/)).toBeNull();
    await waitFor(() => expect(within(form).getByRole('button', { name: 'Send' })).toBeEnabled());
    await user.click(within(form).getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(sends(adapter)).toHaveLength(1));
    const sent = sends(adapter)[0]!;
    expect(sent.items).toEqual([{ type: 'localFile', path: `/data/attachments/inbox-session/${stored[0]!.name}`, name: stored[0]!.name, mime: 'text/plain', size: new Blob([BIG]).size }]);
    expect(sent.context_items).toBeUndefined();
    expect(sent.composer_document?.segments).toEqual([{ type: 'reference', id: expect.any(String), referenceType: 'attachment', label: 'Pasted text (4000 lines)' }]);
    // The sent message shows it as a paste too.
    await waitFor(() => expect(document.querySelector('[data-testid^="attachments-sent-"] .imc-paste')).not.toBeNull());
    expect(document.querySelector('[data-testid^="attachments-sent-"]')!.textContent).not.toMatch(/pasted-text-/);
  });

  it('a group channel stores a big paste in its own Host store (0.7.7)', async () => {
    const posted: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      const file = (init.body as FormData).get('file') as File;
      posted.push(url);
      return new Response(JSON.stringify({ id: 'p1', ref: 'p1', path: `/store/channel/${file.name}`, name: file.name, size: file.size, mime: file.type }),
        { status: 200, headers: { 'Content-Type': 'application/json' } });
    }));
    try {
      await setup({ upload: null });
      const form = screen.getByTestId('main-composer');
      paste(within(form).getByRole('textbox'), { text: BIG });
      await waitFor(() => expect(posted).toEqual(['/api/pa/channels/build/attachments']));
      expect(within(form).queryByText(/can’t|Couldn’t|place on disk/)).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('stores a 200 KB paste in the thread composer too', async () => {
    const { upload, calls } = uploader();
    const { adapter, user } = await setup({ upload, pane: { kind: 'thread', rootId: 'question' } });
    const form = await screen.findByTestId('thread-composer');
    paste(within(form).getByRole('textbox'), { text: BIG });
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toMatch(/^pasted-text-/);
    await waitFor(() => expect(within(form).getByRole('button', { name: 'Send reply' })).toBeEnabled());
    await user.click(within(form).getByRole('button', { name: 'Send reply' }));
    await waitFor(() => expect(sends(adapter)).toHaveLength(1));
    expect(sends(adapter)[0]!.items?.map(item => [item.type, 'path' in item ? item.path : null])).toEqual([['localFile', `/store/${calls[0]}`]]);
  });

  it('stores a 200 KB paste in a conversation with a bot too', async () => {
    const { upload, calls } = uploader();
    const { adapter, user } = await setup({ upload, channelId: 'inbox-dm' });
    const form = screen.getByTestId('main-composer');
    paste(within(form).getByRole('textbox'), { text: BIG });
    await waitFor(() => expect(within(form).getByRole('button', { name: 'Send' })).toBeEnabled());
    await user.click(within(form).getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(sends(adapter)).toHaveLength(1));
    expect(sends(adapter)[0]!.items?.map(item => [item.type, 'path' in item ? item.path : null])).toEqual([['localFile', `/store/${calls[0]}`]]);
  });

  it('a message must fit the 2 MB route limit', async () => {
    const { fitsSendLimit, MAX_SEND_BYTES } = await import('../src/im-composer/model.js');
    const paste64 = (i: number) => ({ type: 'pastedText' as const, id: `p${i}`, text: 'z'.repeat(64 * 1024 - 64), lineCount: 1, byteSize: 64 * 1024 - 64 });
    expect(MAX_SEND_BYTES).toBe(2 * 1024 * 1024);
    // The most a composer can hold (16 full pastes and a long text) fits.
    expect(fitsSendLimit('t'.repeat(32000), { context_items: Array.from({ length: 16 }, (_, i) => paste64(i)) })).toBe(true);
    expect(fitsSendLimit('', { context_items: Array.from({ length: 40 }, (_, i) => paste64(i)) })).toBe(false);
  });
});

describe('room and duplicates (U5)', () => {
  it('two quick adds of the same path make one chip, and the context cap holds across them', async () => {
    (window as unknown as { gianDesktop: unknown }).gianDesktop = { files: { pathForFile: (file: File) => `/Users/me/${file.name}` } };
    await setup();
    const form = screen.getByTestId('main-composer');
    const files = (names: string[]) => names.map(name => new File(['x'], name, { type: 'text/plain' }));
    act(() => {
      fireEvent.drop(form, { dataTransfer: { types: ['Files'], files: files(['a.md', 'b.md']) } });
      fireEvent.drop(form, { dataTransfer: { types: ['Files'], files: files(['a.md', 'c.md']) } });
    });
    expect(form.querySelectorAll('.imc-card')).toHaveLength(3);
    act(() => {
      fireEvent.drop(form, { dataTransfer: { types: ['Files'], files: files(Array.from({ length: 10 }, (_, i) => `x${i}.md`)) } });
      fireEvent.drop(form, { dataTransfer: { types: ['Files'], files: files(Array.from({ length: 10 }, (_, i) => `y${i}.md`)) } });
    });
    expect(form.querySelectorAll('.imc-card')).toHaveLength(16);
  });
});

describe('a sent message after a reload (U4)', () => {
  it('shows its picture from the entry route, opens it large, and copies a path', async () => {
    const { SentAttachments } = await import('../src/im-composer/SentAttachments.js');
    const { ImageZoomContext } = await import('@gian/chat-ui');
    const zoom = vi.fn();
    const user = userEvent.setup();
    const writeText = vi.spyOn(navigator.clipboard, 'writeText');
    render(
      <LocaleProvider>
        <ImageZoomContext.Provider value={zoom}>
          <SentAttachments entryId="e1" testId="sent" attachmentUrl={ref => `/api/pa/channels/build/entries/e1/attachments/${ref}`}
                           attachments={[{ ref: 'path-1', name: 'chart.png', kind: 'image' }, { ref: 'f-1', name: 'notes.pdf', kind: 'file' }]}
                           context={[{ type: 'file', id: 'c1', path: '/Users/me/acme/notes.md', name: 'notes.md' }]} />
        </ImageZoomContext.Provider>
      </LocaleProvider>,
    );
    const tile = screen.getByTestId('sent-image-path-1');
    expect(tile.querySelector('img')).toHaveAttribute('src', '/api/pa/channels/build/entries/e1/attachments/path-1');
    await user.click(within(tile).getByRole('button', { name: 'Open chart.png' }));
    expect(zoom).toHaveBeenCalledWith('/api/pa/channels/build/entries/e1/attachments/path-1', 'chart.png');
    await user.click(screen.getByRole('button', { name: 'Copy the path of notes.md' }));
    expect(writeText).toHaveBeenCalledWith('/Users/me/acme/notes.md');
    expect(await screen.findByRole('button', { name: 'Copied the path of notes.md' })).toBeInTheDocument();
    // A file has no picture route: its name only.
    expect(screen.getByTestId('sent-file-f-1')).toHaveTextContent('notes.pdf');
  });
});
