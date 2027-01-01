// v0.8.8: words sent into a running answer are never lost. Refused, they are
// back in the draft they came from and a note says why; with no answer, the
// transcript keeps them until somebody knows what became of them.
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { $getRoot, type LexicalEditor, type TextNode } from 'lexical';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ComposerDocument, EventEnvelope, MessageContextItem, Session } from '@gian/shared';
import { loadEvents } from '../src/api.js';
import { Composer, joinDrafts, returnToComposer, type ComposerDraft } from '../src/components/Composer.js';
import { clearComposerCapabilityCaches } from '../src/components/composer/capabilities.js';
import { __resetFeedback, getSnapshot } from '../src/feedback.js';
import { EN } from '../src/i18n/en.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { createOperationDispatcher } from '../src/operations/dispatcher.js';
import { refusalOf, sawMessages, steer, steerAnsweredLate, wireSteerPlace } from '../src/operations/steer.js';
import { createOperationStore } from '../src/operations/store.js';
import { THIS_PAGE } from '../src/other-pages.js';
import { clearSessionOutbox, outboxOf, useOutbox, type SentWords } from '../src/session-outbox.js';
import { unsureSteers } from '../src/views/unsure-steer.js';
import type { QueueEntry } from '../src/types.js';
import { FakeOperationTransport } from './operation-test-utils.js';
import { caretOf, press, typeInlineComposer, typeKeys } from './inline-composer-test-utils.js';
import { browserLocks, writtenElsewhere } from './other-window.js';

vi.mock('../src/desktop-bridge.js', () => ({ desktopBridge: () => undefined }));
vi.mock('../src/api.js', async original => ({
  ...await original<typeof import('../src/api.js')>(),
  loadEvents: vi.fn(), loadProxyModels: vi.fn(async () => []), loadProxyCapabilities: vi.fn(async () => ({})),
  loadSlashCommands: vi.fn(async () => []), loadSessionSlashCommands: vi.fn(async () => []), loadNativeConfig: vi.fn(async () => null),
}));

const REFUSED = { code: 'INTERNAL_ERROR', message: 'proxy rpc error -32000 (RUNTIME_ERROR): The turn takes no more words.' };
const key = (id = 'one') => `gian.composer.draft.v4.${id}`;
const outKey = (id: string) => `gian.session.outbox.v1.${id}`;
const text = (value: string) => ({ type: 'text' as const, text: value });
const chip = (id: string, label: string, referenceType: 'context' | 'attachment' = 'context') => ({ type: 'reference' as const, id, referenceType, label });
const doc = (...segments: ComposerDocument['segments']): ComposerDocument => ({ version: 1, segments });
const folder: MessageContextItem = { type: 'folder', id: 'f1', path: '/work/app', name: 'app' };
const picture = { id: 'a1', path: '/store/shot.png', name: 'shot.png', mime: 'image/png', size: 10 };
const draft = (words: string, more: Partial<ComposerDraft> = {}): ComposerDraft => ({ text: words, document: doc(text(words)), attachments: [], contextItems: [], ...more });
const whole = draft('look at in this picture', {
  document: doc(text('look at '), chip('f1', 'app'), text(' in this picture '), chip('a1', 'shot.png', 'attachment')), attachments: [picture], contextItems: [folder],
});
const stored = (id = 'one') => JSON.parse(localStorage.getItem(key(id)) ?? 'null') as ComposerDraft | null;
const notes = () => getSnapshot().toasts.map(({ title, message }) => [title, message]);
const settle = () => act(async () => { await new Promise(go => setTimeout(go, 0)); });
const session = (id: string) => ({
  id, name: id, type: 'coding', workspace_id: 'w1', executor: 'codex', model: 'gpt-5.6-sol', approval_mode: 'ask', thinking_effort: 'medium', active_channel: 'web',
  status: 'running', archived: 0, executor_config: { schemaVersion: 1, values: {} }, native_config_options: [], created_at: '2026-07-29T00:00:00.000Z', updated_at: '2026-07-29T00:00:00.000Z',
} as unknown as Session);

let line: FakeOperationTransport, timers: Array<() => void>, ops: ReturnType<typeof createOperationDispatcher>;
const sent = () => line.sent.map(message => (message as { text: string }).text);
const idOf = (index = 0) => (line.sent[index] as unknown as { send_id: string }).send_id;
const answer = async (index: number, error?: { code: string; message: string }) => {
  const { request_id } = line.sent[index] as unknown as { request_id: string };
  await act(async () => { line.emit({ type: 'operation:result', request_id, request_type: 'message:steer', ok: !error, ...(error ? { error } : {}) } as never); });
};
/** Ten seconds without an answer. */
const giveUp = () => act(async () => { for (const over of timers.splice(0)) over(); });
const drop = () => act(async () => { line.close(); });
const send = (words: string, more?: ComposerDraft, sessionId = 'one') => act(async () => { steer(ops, { sessionId, text: words }, more ?? draft(words)); });

beforeEach(() => {
  localStorage.clear();
  clearSessionOutbox();
  clearComposerCapabilityCaches();
  __resetFeedback();
  vi.mocked(loadEvents).mockReset();
  Object.defineProperties(URL, { createObjectURL: { configurable: true, value: vi.fn(() => 'blob:here') }, revokeObjectURL: { configurable: true, value: vi.fn() } });
  line = new FakeOperationTransport();
  timers = [];
  ops = createOperationDispatcher({
    store: createOperationStore(), transport: line, onLate: steerAnsweredLate,
    setTimeout: ((over: () => void) => { timers.push(over); return over; }) as never, clearTimeout: ((over: () => void) => { timers = timers.filter(one => one !== over); }) as never,
  });
  wireSteerPlace({ nameOf: id => `Session ${id}`, open });
});
const open = vi.fn();
afterEach(async () => { await drop(); ops.dispose(); wireSteerPlace(null); vi.restoreAllMocks(); open.mockReset(); });

/** The box of a session, sending as the app does. */
function box(id = 'one') {
  const of = (id: string) => (
    <LocaleProvider locale="en">
      <Composer session={session(id)} executor="codex" workspaceId="w1" disabled running canSteer onSend={vi.fn()} onStop={vi.fn()} onSetMode={vi.fn()} onQueueAdd={vi.fn()}
                onSteer={(words, options, whole) => steer(ops, { sessionId: id, text: words, ...options }, whole)} />
    </LocaleProvider>
  );
  const view = render(of(id));
  return { field: screen.getByRole('textbox'), close: view.unmount, go: (other: string) => view.rerender(of(other)) };
}
const steerKey = (field: HTMLElement) => act(async () => { press(field, 'Enter', { metaKey: true }); });
const wordsIn = (field: HTMLElement) => [...field.querySelectorAll('p')].map(line => (line.childNodes.length === 1 && line.firstChild!.nodeName === 'BR' ? '' : [...line.childNodes].map(node => (node.nodeName === 'BR' ? '\n' : node.textContent)).join(''))).join('\n\n');

describe('words that were refused', () => {
  it('are back in the box with their file and their mention, in the same order, and a note says so', async () => {
    localStorage.setItem(key(), JSON.stringify(whole));
    const { field } = box();
    await steerKey(field);
    expect(line.sent[0]).toMatchObject({ type: 'message:steer', session_id: 'one', context_items: [folder], send_id: expect.any(String) });
    expect(field).toHaveTextContent('');
    expect(stored()).toBeNull();
    await answer(0, REFUSED);
    await settle();
    expect(stored()).toMatchObject({ document: whole.document, attachments: [picture], contextItems: [folder] });
    expect(screen.getByTestId('composer-files').children).toHaveLength(2);
    expect(notes()).toEqual([['The agent didn’t take your message into this answer.', 'Your message is back in the box. Try again, or add it to the queue.']]);
    expect([outboxOf('one'), Object.keys(localStorage).filter(one => one.startsWith(outKey('')))]).toEqual([[], []]);
    // Sent once more, it is the same message.
    await steerKey(field);
    expect(line.sent).toHaveLength(2);
    expect({ ...line.sent[1], request_id: '', send_id: '' }).toEqual({ ...line.sent[0], request_id: '', send_id: '' });
    expect(idOf(1)).not.toBe(idOf(0));
  });

  it('stand before what was written meanwhile, and the caret stays where it was', async () => {
    const { field } = box();
    typeInlineComposer(field, 'first words');
    await steerKey(field);
    typeKeys(field, 'and more');
    act(() => (field as HTMLElement & { __lexicalEditor: LexicalEditor }).__lexicalEditor.update(() => { $getRoot().getFirstDescendant<TextNode>()!.select(3, 3); }, { discrete: true }));
    expect(caretOf(field)).toBe(3);
    await answer(0, REFUSED);
    await settle();
    expect(wordsIn(field)).toBe('first words\n\nand more');
    expect(caretOf(field)).toBe(3);
    typeKeys(field, '!');
    expect(wordsIn(field)).toBe('first words\n\nand! more');
    await settle();
    expect(stored()?.text).toBe('first words\n\nand! more');
  });

  it('go into the draft of their own session when another one is open, and the note leads there', async () => {
    localStorage.setItem(key(), JSON.stringify(draft('written since')));
    const { field } = box('two');
    await send('first words');
    await answer(0, REFUSED);
    expect(field).toHaveTextContent('');
    expect(stored()?.text).toBe('first words\n\nwritten since');
    expect(notes()).toEqual([['The agent didn’t take your message into this answer.', 'Your message is back in the box of “Session one”. Try again, or add it to the queue.']]);
    const [note] = getSnapshot().toasts;
    note!.action!.run();
    expect([note!.action!.label, open.mock.calls]).toEqual(['Open', [['one']]]);
  });

  it('are in the stored draft at once, whether the box is there or not, and only once', async () => {
    const at: Array<string | undefined> = [];
    act(() => { returnToComposer('one', draft('first words')); at.push(stored()?.text); returnToComposer('one', draft('first words')); at.push(stored()?.text); });
    const { field } = box('two');
    act(() => { expect(returnToComposer('two', draft('first words'))).toBe(true); at.push(stored('two')?.text); });
    expect(at).toEqual(['first words', 'first words', 'first words']);
    expect(wordsIn(field)).toBe('first words');
  });

  it('may be no words at all: a picture alone comes back, too', async () => {
    const alone = draft('', { document: doc(chip('a1', 'shot.png', 'attachment')), attachments: [picture] });
    box('two');
    await settle();
    for (const id of ['one', 'two']) {
      act(() => { returnToComposer(id, alone); });
      expect(stored(id)).toMatchObject({ document: alone.document, attachments: [picture] });
    }
    expect(screen.getByTestId('composer-files').children).toHaveLength(1);
  });

  it('come back together with what was sent behind them, and nothing behind them goes out', async () => {
    const { field } = box();
    await send('one');
    await send('two');
    await send('three');
    expect(sent()).toEqual(['one']);
    await answer(0);
    expect(sent()).toEqual(['one', 'two']);
    await answer(1, REFUSED);
    await settle();
    expect(sent()).toEqual(['one', 'two']);
    expect(wordsIn(field)).toBe('two\n\nthree');
    expect(notes()).toEqual([['The agent didn’t take your message into this answer.', 'Your messages are back in the box. Try again, or add it to the queue.']]);
  });

  it('wait while an input method is in the middle of a word, and are safe meanwhile', async () => {
    const { field } = box();
    typeInlineComposer(field, 'first words');
    await steerKey(field);
    act(() => { field.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })); });
    await answer(0, REFUSED);
    await act(async () => { await new Promise(go => setTimeout(go, 120)); });
    expect(field).not.toHaveTextContent('first words');
    expect(outboxOf('one').map(item => item.text)).toEqual(['first words']);
    act(() => { field.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true })); });
    await waitFor(() => expect(field).toHaveTextContent('first words'));
    expect(outboxOf('one')).toEqual([]);
  });

  it.each([['first words', 'first words'], ['first', 'first words\n\nfirst'], ['first words and more', 'first words\n\nfirst words and more']])('stand there once when somebody has written the same again meanwhile: %s', async (meanwhile, all) => {
    const { field } = box();
    typeInlineComposer(field, 'first words');
    await steerKey(field);
    typeKeys(field, meanwhile);
    await answer(0, REFUSED);
    await settle();
    expect([wordsIn(field), stored()?.text]).toEqual([all, all]);
  });

  it('never went out without a connection', async () => {
    line.send = (() => 'dropped') as never;
    const { field } = box();
    typeInlineComposer(field, 'first words');
    await steerKey(field);
    await settle();
    expect(field).toHaveTextContent('first words');
    expect(notes()).toEqual([['Gian isn’t connected right now.', 'Your message is back in the box. Send it again once it is.']]);
    line.send = () => { throw new Error('no line'); };
    await steerKey(field);
    await settle();
    expect(field).toHaveTextContent('first words');
    expect(notes()).toHaveLength(2);
  });

  it.each([
    ['SESSION_BUSY', 'session is busy', 'The agent can’t take more words right now.'],
    ['INTERNAL_ERROR', 'proxy rpc error -32000 (SESSION_BUSY): busy', 'The agent can’t take more words right now.'],
    ['INTERNAL_ERROR', 'proxy rpc error -32000 (TURN_NOT_FOUND): no turn', 'The answer has just ended.'],
    ['INTERNAL_ERROR', 'proxy rpc error -32000 (RUNTIME_AUTH_REQUIRED): log in', 'Nobody is signed in to this agent.'],
    ['CAPABILITY_NOT_SUPPORTED', 'capability not supported: turn.steer', 'This agent takes no messages while it works.'],
    ['TRANSPORT_NOT_READY', 'Connection is not ready', 'Gian isn’t connected right now.'],
    ['INTERNAL_ERROR', 'proxy rpc error -32603: SESSION_BUSY in the words of the agent', 'The agent didn’t take your message into this answer.'],
    ['INTERNAL_ERROR', 'the connector went away', 'The agent didn’t take your message into this answer.'],
    ['INTERNAL_ERROR', 'proxy rpc error -32000 (RUNTIME_UNAVAILABLE): turn/steer took too long', 'The agent didn’t take your message into this answer.'],
    ['NOT_FOUND', 'no such session', 'The agent didn’t take your message into this answer.'],
  ])('%s: %s', (code, message, said) => {
    const { reason, why } = refusalOf({ code, message });
    expect(why).toBe(said);
    expect(EN[`steer.next.${reason}`]).toMatch(/\.$/);
    expect(refusalOf({ code, message }).sure).toBe(!/went away|too long/.test(message));
  });

  it('lose nothing when two drafts have the same mention under two names', () => {
    const one = draft('see app', { document: doc(text('see '), chip('f1', 'app')), contextItems: [folder] });
    const two = draft('and work', { document: doc(text('and '), chip('f1', 'work')), contextItems: [{ ...folder, name: 'work' }] });
    const both = joinDrafts([one, two]);
    expect(both.document.segments.map(segment => (segment.type === 'text' ? segment.text : `[${segment.label}]`)).join('')).toBe('see [app]\n\nand [work]');
    expect(both.contextItems).toEqual([folder]);
    expect(joinDrafts([whole, whole])).toMatchObject({ attachments: [picture], contextItems: [folder] });
  });
});

/** What the transcript says of words nobody knows about. */
function Unsure({ queue = [] }: { queue?: QueueEntry[] }) {
  return <LocaleProvider locale="en">{unsureSteers(useOutbox('one'), queue, 'codex').map(({ id, node }) => <div key={id} data-testid="bubble">{typeof node === 'function' ? node({} as never) : node}</div>)}</LocaleProvider>;
}
const bubbles = () => screen.queryAllByTestId('bubble').map(one => one.textContent);
const event = (sendId: string, ts = Date.now()): EventEnvelope => ({ session_id: 'one', turn: 1, call_id: 't', event: 'user.steer', ts, data: { text: 'first words', send_id: sendId } });
const page = (events: EventEnvelope[], more: { hasMore?: boolean; nextCursor?: number | null } = {}) => ({ events, hasMore: false, nextCursor: null, ...more }) as never;
const putBackButton = () => screen.queryByRole('button', { name: 'Put it back in the box' });

describe('words with no answer', () => {
  it('stay out of the box, and wait in the transcript while an answer may still come', async () => {
    render(<Unsure />);
    await send('first words');
    // On their way they look as before: nowhere.
    expect(bubbles()).toEqual([]);
    await giveUp();
    expect(stored()).toBeNull();
    expect(notes()).toEqual([]);
    expect(bubbles()).toEqual([expect.stringMatching(/first words.*the agent hasn’t answered yet$/)]);
    expect(putBackButton()).toBeNull();
    // Taken after all.
    await answer(0);
    expect([bubbles(), stored(), outboxOf('one')]).toEqual([[], null, []]);
  });

  it('come back when they are refused late, and not when the agent only fell silent', async () => {
    render(<Unsure />);
    await send('first words');
    await giveUp();
    await answer(0, REFUSED);
    expect([stored()?.text, bubbles().length]).toEqual(['first words', 0]);
    localStorage.removeItem(key());
    await send('second words');
    await giveUp();
    await answer(1, { code: 'INTERNAL_ERROR', message: 'context deadline exceeded' });
    expect(stored()).toBeNull();
    expect(bubbles()).toEqual([expect.stringMatching(/second words.*may not have been sent/)]);
    expect(putBackButton()).not.toBeNull();
  });

  it.each([
    'proxy: process exited: stdin closed during write',
    'proxy: process exited: stdout closed',
    'proxy: protocol violation: turn.steer invalid ack',
    'proxy rpc error -32000 (RUNTIME_UNAVAILABLE): the agent went away',
    'proxy rpc error -32000 (CANCELLED): stopped',
  ])('also when an error says so at once, and that is no refusal: %s', async message => {
    const { field } = box();
    render(<Unsure />);
    typeInlineComposer(field, 'first words');
    await steerKey(field);
    typeKeys(field, 'second words');
    await steerKey(field);
    await answer(0, { code: 'INTERNAL_ERROR', message });
    await settle();
    // The agent may have the first ones: they don't go back by themselves. The second ones never went out.
    expect(bubbles()).toEqual([expect.stringMatching(/first words.*may not have been sent/)]);
    expect(putBackButton()).not.toBeNull();
    expect(outboxOf('one')).toMatchObject([{ text: 'first words', state: 'unsure', waits: false }]);
    expect([wordsIn(field), stored()?.text]).toEqual(['second words', 'second words']);
    expect(notes()).toEqual([['Your next message wasn’t sent.', 'Your message is back in the box. First see what became of the one before it.']]);
    expect(sent()).toEqual(['first words']);
  });

  it('are the first of the line only: the ones behind them never went out', async () => {
    render(<Unsure />);
    await send('one');
    await send('two');
    await drop();
    expect(sent()).toEqual(['one']);
    expect(stored()?.text).toBe('two');
    expect(bubbles()).toEqual([expect.stringMatching(/one.*may not have been sent/)]);
    expect(notes()).toEqual([['Your next message wasn’t sent.', 'Your message is back in the box of “Session one”. First see what became of the one before it.']]);
  });

  it('need nothing more when the connection goes after the ten seconds: no answer comes', async () => {
    render(<Unsure />);
    await send('first words');
    await giveUp();
    await drop();
    expect(bubbles()).toEqual([expect.stringMatching(/may not have been sent/)]);
    // An answer that belongs to nobody.
    await answer(0, REFUSED);
    expect(stored()).toBeNull();
  });

  it('are gone once the Host\'s record has them, or stand in the queue', async () => {
    const view = render(<Unsure />);
    await send('first words');
    await drop();
    act(() => sawMessages('one', [event('somebody-else')]));
    act(() => sawMessages('two', [event(idOf())]));
    expect(bubbles()).toHaveLength(1);
    view.rerender(<Unsure queue={[{ id: 'q', text: 'first words' }]} />);
    expect(bubbles()).toEqual([]);
    view.rerender(<Unsure />);
    act(() => sawMessages('one', [{ ...event('x'), data: {}, display: { data: { send_id: idOf() } } as never }]));
    expect([bubbles(), stored(), outboxOf('one')]).toEqual([[], null, []]);
  });

  it('go back when somebody wants them and the record doesn\'t have them, read as far back as needed', async () => {
    const user = userEvent.setup();
    render(<Unsure />);
    await send('first words', whole);
    await drop();
    vi.mocked(loadEvents)
      .mockResolvedValueOnce(page([event('later')], { hasMore: true, nextCursor: 7 }))
      .mockResolvedValueOnce(page([event('long-before', Date.now() - 3_600_000)], { hasMore: true, nextCursor: 3 }));
    await user.click(putBackButton()!);
    await waitFor(() => expect(stored()).toMatchObject({ document: whole.document, attachments: [picture], contextItems: [folder] }));
    expect(vi.mocked(loadEvents).mock.calls).toEqual([['one', null], ['one', 7]]);
    expect([bubbles(), notes()]).toEqual([[], []]);
    // The agent was only slow.
    act(() => sawMessages('one', [event('later')]));
    expect(notes()).toEqual([]);
    act(() => sawMessages('one', [event(idOf())]));
    act(() => sawMessages('one', [event(idOf())]));
    expect(notes()).toEqual([['The message you put back did arrive after all.', 'It stands in the conversation. Take it out of the box, or it goes out twice.']]);
  });

  it('stay out of the box when they did arrive, and where they are when nobody can tell', async () => {
    const user = userEvent.setup();
    render(<Unsure />);
    await send('first words');
    await drop();
    vi.mocked(loadEvents).mockRejectedValueOnce(new Error('offline'));
    await user.click(putBackButton()!);
    await waitFor(() => expect(notes()).toEqual([[undefined, 'Gian can’t check right now whether this message arrived. Try again in a moment.']]));
    expect([bubbles().length, stored()]).toEqual([1, null]);
    vi.mocked(loadEvents)
      .mockResolvedValueOnce(page([event('later')], { hasMore: true, nextCursor: 7 }))
      .mockResolvedValueOnce(page([event(idOf())]));
    await user.click(putBackButton()!);
    await waitFor(() => expect(bubbles()).toEqual([]));
    expect(stored()).toBeNull();
    expect(notes().at(-1)).toEqual([undefined, 'This message did arrive.']);
  });
});

describe('several windows', () => {
  const theirs = (more: Partial<SentWords> = {}): SentWords => ({ id: 's1', session: 'one', text: 'first words', at: 5, by: 'other', state: 'sending', draft: draft('first words'), ...more });
  /** Another window puts words back: it says so, and then stores the draft. */
  const backElsewhere = (then: ComposerDraft, by = 'other') => {
    writtenElsewhere(outKey('s1'), theirs());
    writtenElsewhere(outKey('s1'), theirs({ state: 'back', draft: then.contextItems.length > 0 ? then : draft('first words') }));
    writtenElsewhere(outKey('s1'), null);
    writtenElsewhere(key(), { ...then, by });
  };
  const compose = (field: HTMLElement, type: 'compositionstart' | 'compositionend') => act(() => { field.dispatchEvent(new CompositionEvent(type, { bubbles: true })); });

  it('a box that shows the draft has the words once, whether somebody writes in it or not', async () => {
    const { field } = box();
    backElsewhere(draft('first words'));
    await settle();
    expect(wordsIn(field)).toBe('first words');
    expect(notes()).toEqual([]);
  });

  it('an input method at work in another box of this window doesn\'t double them', async () => {
    const { field } = box();
    const { getByTestId } = render(<input data-testid="another box" />);
    compose(getByTestId('another box'), 'compositionstart');
    backElsewhere(draft('first words\n\nand more'));
    await settle();
    expect(wordsIn(field)).toBe('first words\n\nand more');
    compose(getByTestId('another box'), 'compositionend');
    await act(async () => { await new Promise(go => setTimeout(go, 120)); });
    expect([wordsIn(field), stored()?.text]).toEqual(['first words\n\nand more', 'first words\n\nand more']);
  });

  const leave = (field: HTMLElement) => act(() => { field.blur(); field.dispatchEvent(new FocusEvent('focusout', { bubbles: true })); });
  it.each([
    ['goes on writing', () => {}],
    ['leaves the box in the same moment', leave],
    ['closes the box in the same moment', (_field: HTMLElement, { close }: ReturnType<typeof box>) => close()],
  ] as Array<[string, (field: HTMLElement, box: ReturnType<typeof box>) => void]>)('an input method at work in this box ends its word first, also when somebody %s', async (_what, then) => {
    const shown = box(), { field } = shown;
    act(() => { press(field, 'a'); });
    typeKeys(field, 'and more');
    await settle();
    compose(field, 'compositionstart');
    // It had not heard of the last letters.
    backElsewhere(whole, THIS_PAGE);
    await settle();
    expect(wordsIn(field).replaceAll('\u200b', '')).toBe('and more');
    compose(field, 'compositionend');
    then(field, shown);
    await act(async () => { await new Promise(go => setTimeout(go, 120)); });
    const all = 'look at  in this picture \n\nand more';
    expect(stored()).toMatchObject({ text: all, attachments: [picture], contextItems: [folder] });
    if (!field.isConnected) return;
    leave(field);
    await settle();
    expect([field.textContent, stored()?.text]).toEqual(['look at app in this picture shot.pngand more', all]);
  });

  it('go along with a box that goes to another session before the draft with them is here', async () => {
    const { field, go } = box();
    act(() => { press(field, 'a'); });
    typeKeys(field, 'and more');
    compose(field, 'compositionstart');
    writtenElsewhere(outKey('s1'), theirs({ state: 'back', draft: whole }));
    compose(field, 'compositionend');
    go('two');
    await settle();
    expect(stored()).toMatchObject({ text: 'look at  in this picture \n\nand more', attachments: [picture], contextItems: [folder] });
    expect(stored('two')).toBeNull();
  });

  it.each([['with', 'one'], ['without', 'two']])('leave the other words to the window that wrote them, %s a box here', async (_box, shown) => {
    localStorage.setItem(key(), JSON.stringify({ ...draft('and more'), by: 'other' }));
    box(shown);
    await settle();
    act(() => { returnToComposer('one', draft('first words')); });
    await settle();
    expect(stored()).toMatchObject({ text: 'first words\n\nand more', by: 'other' });
  });

  it('files and mentions come along', async () => {
    const { field } = box();
    writtenElsewhere(outKey('s1'), theirs({ state: 'back', draft: whole }));
    writtenElsewhere(key(), { ...whole, by: 'other' });
    await settle();
    expect(screen.getByTestId('composer-files').children).toHaveLength(2);
    expect(field).toHaveTextContent('look at app in this picture');
    expect(stored()).toMatchObject({ document: whole.document, attachments: [picture], contextItems: [folder] });
  });

  it('a page that slept shows them only if they are still there', async () => {
    const { field } = box();
    // It hears of all of it now, and by now they have gone out again.
    for (const [name, newValue] of [[outKey('s1'), JSON.stringify(theirs({ state: 'back' }))], [outKey('s1'), null], [key(), JSON.stringify(draft('first words'))], [key(), null]] as const) act(() => { window.dispatchEvent(new StorageEvent('storage', { key: name, newValue, storageArea: localStorage })); });
    await settle();
    expect([wordsIn(field), stored()]).toEqual(['', null]);
  });

  it('one without a box for it leaves the draft to the other', async () => {
    const { field } = box('two');
    writtenElsewhere(outKey('s1'), theirs());
    writtenElsewhere(key(), { ...draft('first words\n\nand more'), by: 'other' });
    writtenElsewhere(outKey('s1'), theirs({ state: 'back' }));
    await settle();
    expect([stored()?.text, wordsIn(field), stored('two')]).toEqual(['first words\n\nand more', '', null]);
  });

  it('a box that goes away doesn\'t store its older words over the ones that came back', async () => {
    localStorage.setItem(key(), JSON.stringify(draft('older words')));
    const { field, close } = box();
    await settle();
    expect(wordsIn(field)).toBe('older words');
    localStorage.setItem(key(), JSON.stringify(draft('first words\n\nolder words')));
    close();
    expect(stored()?.text).toBe('first words\n\nolder words');
  });

  it('a box somebody writes in keeps the caret and gets them once, also in the end', async () => {
    const { field } = box();
    act(() => { press(field, 'a'); });
    typeKeys(field, 'and more');
    await settle();
    // The other one had not heard of the last letters when it stored the draft, and that was before this one hears of anything.
    localStorage.setItem(key(), JSON.stringify({ ...draft('first words\n\nand mo'), by: 'other' }));
    writtenElsewhere(outKey('s1'), theirs({ state: 'back' }));
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: key(), newValue: '{}', storageArea: localStorage })); });
    await settle();
    expect([wordsIn(field), caretOf(field)]).toEqual(['first words\n\nand more', 8]);
    expect(stored()?.text).toBe('first words\n\nand more');
    act(() => { field.blur(); field.dispatchEvent(new FocusEvent('focusout', { bubbles: true })); });
    await settle();
    expect(wordsIn(field)).toBe('first words\n\nand more');
    expect(stored()?.text).toBe('first words\n\nand more');
  });

  it('another window\'s words are its own affair while it is open; when it is gone nobody knows', async () => {
    const locks = browserLocks();
    try {
      void navigator.locks.request('gian.page:other', () => new Promise(() => {}));
      render(<Unsure />);
      writtenElsewhere(outKey('s1'), theirs());
      writtenElsewhere(outKey('s2'), theirs({ id: 's2', at: 6, text: 'asked again', state: 'unsure', waits: true }));
      await settle();
      expect(bubbles()).toEqual([expect.stringMatching(/asked again.*hasn’t answered yet/)]);
      act(() => locks.close('other'));
      await settle();
      expect(bubbles()).toEqual([expect.stringMatching(/first words.*may not have been sent/), expect.stringMatching(/asked again.*may not have been sent/)]);
      expect(stored()).toBeNull();
    } finally { locks.remove(); }
  });

  it('a page that opens has what was left', async () => {
    for (const item of [theirs(), theirs({ id: 's2', at: 4, text: 'to a bot', draft: undefined }), theirs({ id: 's3', at: 6, state: 'unsure' })]) localStorage.setItem(outKey(item.id), JSON.stringify(item));
    localStorage.setItem(outKey('broken'), '{"id":');
    vi.resetModules();
    const fresh = await import('../src/session-outbox.js');
    // Without the browser's locks nobody waits for the other window.
    expect(fresh.outboxOf('one').map(({ id, state }) => [id, state])).toEqual([['s2', 'failed'], ['s1', 'unsure'], ['s3', 'unsure']]);
    fresh.clearSessionOutbox();
  });

  it('what another window put back, or the record had there, is not put back here again', async () => {
    render(<Unsure />);
    await send('first words');
    await drop();
    // The other one was faster, and this one hasn't heard of it yet.
    localStorage.removeItem(outKey(idOf()));
    vi.mocked(loadEvents).mockResolvedValue(page([]));
    await userEvent.setup().click(putBackButton()!);
    await settle();
    expect([stored(), bubbles()]).toEqual([null, []]);
  });

  it('are told before the draft is stored', async () => {
    const told: string[] = [];
    const set = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, name: string, value: string) { told.push(`${name.split('.')[1]} ${(JSON.parse(value) as { state?: string }).state ?? ''}`.trim()); });
    await send('first words');
    set.mockClear();
    told.length = 0;
    const real = vi.spyOn(Storage.prototype, 'getItem').mockReturnValue('{}');
    await answer(0, REFUSED);
    real.mockRestore();
    expect(told).toEqual(['session back', 'composer']);
    expect(THIS_PAGE).toBeTruthy();
  });
});
