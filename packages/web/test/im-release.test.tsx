import { readFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { pendingBotMessages, recordedBotEvents } from '../src/bots/BotConversation.js';
import { sendBotMessage } from '../src/bots/bots-client.js';
import * as botOperations from '../src/operations/bots.js';
import { applyEnvelope } from '../src/transcript/apply.js';
import { ErrorBoundary } from '../src/conversations/ErrorBoundary.js';
import { RichTextBox } from '../src/im-composer/RichTextBox.js';
import { StartDmDialog } from '../src/conversations/StartDmDialog.js';
import { hostImExtras as extras, finishImCapture } from '../src/conversations/host-im-extras.js';
import { ConversationStore } from '../src/conversations/conversation-store.js';

it('accepts wrapped and raw bot send responses', async () => {
  const event = { id: 'message' };
  const send = vi.spyOn(botOperations, 'runSendBotMessage');
  for (const response of [{ event }, event]) {
    send.mockResolvedValueOnce(response as never);
    expect(await sendBotMessage('bot', 'text', 'key')).toEqual(event);
  }
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('ignores malformed delivery keys and sorts finite bot timestamps', () => {
  const event = { source: 'bot', kind: 'notice', delivery: 'seen' };
  const detail = { events: [{}, { ...event, key: 4, createdAt: 'bad' },
    { ...event, createdAt: '2026-01-01T00:00:00Z' }, { ...event, createdAt: 10 }] } as never;
  expect(pendingBotMessages(detail, [{ key: 'client', text: 'hi', at: 2, state: 'sent' }])).toHaveLength(1);
  expect(recordedBotEvents(detail, new Set()).map(row => row.createdAt)).toEqual([0, Date.UTC(2026, 0), 10]);
});

it('recovers an isolated failed view', () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  let broken = true;
  function View() {
    if (broken) throw new Error('broken');
    return <span>Recovered</span>;
  }
  render(<ErrorBoundary><View /></ErrorBoundary>);
  broken = false;
  fireEvent.click(screen.getByText('Reload view'));
  expect(screen.getByText('Recovered')).toBeInTheDocument();
});

it.each([
  { event: 'user.steer', data: { input: [{ type: 'text', text: 'now' }] } },
  { event: 'other', display: { type: 'user.steer', data: { text: 'now' } } },
])('renders steer as user text: $event', row => {
  const envelope = { call_id: 'c', ts: 2, turn: 1, ...row };
  expect(applyEnvelope([], envelope as never, 'codex')).toMatchObject([{ kind: 'user', text: 'now' }]);
});

it('renders ordered list markers in the mounted stylesheet and clears the editor after send', async () => {
  const props = { onChange: vi.fn(), onSubmit: vi.fn(), onPaste: () => false, testId: 'rich', placeholder: 'Message' };
  const view = render(<RichTextBox {...props} value={'1. one\n2. two'} />);
  await waitFor(() => expect(view.container.querySelectorAll('ol.composer-md-ol > li.composer-md-li')).toHaveLength(2));
  const css = readFileSync('src/components/composer/composer.css', 'utf8');
  expect(css).toMatch(/\.composer-md-ol \{[^}]*list-style-type: decimal/);
  expect(css).toMatch(/\.composer-md-ol \{[^}]*padding-left: [^}]*24px/);
  view.rerender(<RichTextBox {...props} value="" />);
  await waitFor(() => expect(screen.getByTestId('rich-input').textContent).toBe(''));
});

it.each(['local', 'remote', 'legacy'])('opens the selected %s DM, never creates a bot', async mode => {
  const onOpen = vi.fn();
  const posts: unknown[] = [];
  const member = { kind: 'bot', display_name: 'Builder', id: 'remote', handle: 'make', host_label: 'Mini' };
  vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
    if (path === '/api/pa/remote-bots') return Response.json({ items: [] });
    if (path === '/api/im/dm/search?q=') return Response.json({ dms: [
      { member, can_dm: true }, { member: { ...member, id: 'blocked', display_name: 'Private' }, can_dm: false },
      { member: { ...member, is_local: true, id: 'bot_a', handle: 'local' }, can_dm: true },
    ] });
    expect(path).toBe('/api/im/dm');
    posts.push(JSON.parse(String(init.body)));
    if (mode === 'legacy' && posts.length === 1) return new Response(null, { status: 400 });
    return Response.json(mode === 'remote' ? { conversation: { id: 'channel' } } : { channelId: 'channel' });
  });
  render(<StartDmDialog bots={[{ id: 'a', name: 'Local bot' }, { name: 'Deleted', deletedAt: 123 }] as never}
    onOpen={onOpen} onClose={vi.fn()} />);
  await screen.findByText('Builder');
  expect(screen.queryByText('Private')).toBeNull();
  expect(screen.queryByText('Deleted')).toBeNull();
  if (mode === 'remote') fireEvent.change(screen.getByPlaceholderText('Search bots'), { target: { value: '@make' } });
  fireEvent.click(screen.getByText(mode === 'remote' ? 'Builder' : 'Local bot'));
  await waitFor(() => expect(onOpen).toHaveBeenCalledWith('channel'));
  expect(posts).toEqual(mode === 'remote' ? [{ member_id: 'remote' }] :
    mode === 'legacy' ? [{ bot_id: 'a' }, { member_id: 'bot_a' }] : [{ bot_id: 'a' }]);
});

it('uses Host translation state, cancels by request ID and keeps originals by channel', async () => {
  const fetch = vi.fn(async () => Response.json({ enabled: true, text: 'Hello', targetLanguage: 'en' }));
  vi.stubGlobal('fetch', fetch);
  await extras.translationState!('a');
  await extras.setTranslation!('a', true);
  const input = { channelId: 'a', entryId: 'e', text: 'Hola', purpose: 'read', to: 'en' } as const;
  expect(await extras.translate(input)).toMatchObject({ text: 'Hello', to: 'en' });
  const controller = new AbortController();
  const pending = extras.translate(input, controller.signal);
  controller.abort();
  await pending;
  const calls = fetch.mock.calls as unknown as [string, RequestInit][];
  expect(calls.map(([, init]) => init.method)).toEqual(['GET', 'PATCH', 'POST', 'POST', 'DELETE']);
  const body = JSON.parse(String(calls[3]![1].body));
  expect(body).toMatchObject({ purpose: 'read', sourceId: 'e', text: 'Hola' });
  expect(calls[4]![0]).toBe('/api/im/a/translation/requests/' + body.requestId);
  const record = { entryId: 'e', original: 'Hola', from: '', to: 'en' };
  await extras.recordOriginal('a', record);
  expect(await extras.originals('a')).toEqual([record]);
  expect(await extras.originals('b')).toEqual([]);
  expect(JSON.parse(localStorage.getItem('gian.im.originals:a')!)).toEqual([record]);
});

it('returns an IM PNG only to its target and resolves cancel as null', async () => {
  let cancel = vi.fn();
  const start = vi.fn(async () => ({ ok: true }));
  vi.stubGlobal('gianDesktop', { screenshot: { start, onImCancelled(fn: typeof cancel) { cancel = fn; return vi.fn(); } } });
  const target = { channelId: 'dm', rootId: 'thread' };
  const result = extras.capture(target);
  expect(start).toHaveBeenCalledWith({ kind: 'im', ...target });
  finishImCapture({ target: { kind: 'im', ...target }, id: 'c', filename: 'image.png', mime: 'image/png', bytes: new Uint8Array([1, 2]) });
  expect(await result).toMatchObject({ type: 'image/png', size: 2 });
  const next = extras.capture(target);
  cancel();
  expect(await next).toBeNull();
});

it('refreshes phases for equal-revision messages, attention, receipt and sends', async () => {
  const phase = { entryId: 'm', botId: 'b', phase: 'thinking' };
  for (const key of ['items', 'receipts']) {
    const row = key === 'items' ? phase : { message_id: 'm', bot_member_id: 'b', phase: 'thinking' };
    vi.stubGlobal('fetch', async () => Response.json({ [key]: [row, null] }));
    expect(await extras.phases('dm')).toEqual([phase]);
  }
  const position = { channelId: 'dm', epoch: 'epoch-1', revision: 1 };
  const store = new ConversationStore({
    directory: async () => ({ items: [], nextCursor: null }),
    send: async () => ({ ...position, entryId: 'm', rootId: 'm' }),
  } as never);
  for (const reason of ['messages', 'attention', 'receipt']) await store.handleEvent({ ...position, reason });
  await store.send(position as never);
  expect(store.channel('dm').phaseVersion).toBe(4);
});
