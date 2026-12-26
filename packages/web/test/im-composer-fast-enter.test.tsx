// The IM composers (a conversation, a thread, a bot's DM, editing a message)
// send what is on screen: Enter right after an edit, before React has
// rendered it, still takes the newest words, files and pasted cards.
import { act, render, screen, waitFor, within } from '@testing-library/react';
import { $getRoot, $getSelection, $isRangeSelection, type LexicalEditor, type TextNode } from 'lexical';
import { useEffect, useRef } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../src/i18n/index.js';
import { clearScopeMemory, readDraft, scopeKey, useScopeComposer, type ScopeSend } from '../src/conversations/scope-memory.js';
import { BotDmComposer } from '../src/im-composer/BotDmComposer.js';
import { ImComposer, ImEditComposer } from '../src/im-composer/ImComposer.js';
import { press, typeAndThen, typeInlineComposer } from './inline-composer-test-utils.js';

afterEach(() => { clearScopeMemory(); });

const ROOMS = { conversation: scopeKey('build', null), thread: scopeKey('build', 'root-1'), other: scopeKey('review', null) };
type Deliver = (input: ScopeSend) => Promise<unknown>;

function Room({ scope, deliver }: { scope: string; deliver: Deliver }) {
  const composer = useScopeComposer(scope, deliver);
  return (
    <ImComposer rich composer={composer} upload={null} placeholder="Message" testId="room" retryTestId="room-retry"
                failedLabel="Not sent" sendLabel="Send" retryLabel="Retry" />
  );
}
const room = (scope: string, deliver: Deliver) => <LocaleProvider locale="en"><Room scope={scope} deliver={deliver} /></LocaleProvider>;
async function openRoom(scope: string, deliver = vi.fn<Deliver>(async () => undefined)) {
  const view = render(room(scope, deliver));
  await act(async () => {});
  return { deliver, box: screen.getByTestId('room-input'), send: screen.getByRole('button', { name: 'Send' }), ...view };
}
const texts = (deliver: ReturnType<typeof vi.fn<Deliver>>) => deliver.mock.calls.map(([input]) => input.text);
/** The letter lands in a plain text box and `next` runs before React renders. */
function typePlain(box: HTMLTextAreaElement, text: string, next: () => void = () => {}): void {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, box.value + text);
    box.dispatchEvent(new Event('input', { bubbles: true }));
    next();
  });
}
const manyLines = Array.from({ length: 40 }, (_, index) => `line ${index}`).join('\n');
function paste(box: HTMLElement, text: string): void {
  const event = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', { value: { items: [], files: [], types: ['text/plain'], getData: (type: string) => (type === 'text/plain' ? text : '') } });
  box.dispatchEvent(event);
}

describe.each([['rendered late', true], ['not even committed by the editor', false]])('the last letter, %s', (_name, committed) => {
  it.each(['conversation', 'thread'] as const)('is sent with Enter in a %s', async where => {
    const { deliver, box } = await openRoom(ROOMS[where]);
    typeInlineComposer(box, 'Include the earlier resul');
    typeAndThen(box, 't', () => press(box, 'Enter'), { committed });
    await act(async () => {});
    expect(texts(deliver)).toEqual(['Include the earlier result']);
    expect(box).toHaveTextContent('');
  });

  it('is sent with the Send button', async () => {
    const { deliver, box, send } = await openRoom(ROOMS.conversation);
    typeInlineComposer(box, 'Include the earlier resul');
    typeAndThen(box, 't', () => send.click(), { committed });
    await act(async () => {});
    expect(texts(deliver)).toEqual(['Include the earlier result']);
  });

  it('is enough for a message of one letter', async () => {
    const { deliver, box } = await openRoom(ROOMS.conversation);
    typeAndThen(box, 'y', () => press(box, 'Enter'), { committed });
    await act(async () => {});
    expect(texts(deliver)).toEqual(['y']);
  });

  it('is saved when a message is edited', async () => {
    const onSave = vi.fn(async () => true);
    render(<LocaleProvider locale="en"><ImEditComposer initialMarkdown="the first wor" placeholder="Edit" testId="edit" onSave={onSave} onCancel={() => {}} /></LocaleProvider>);
    await act(async () => {});
    const box = screen.getByTestId('edit-input');
    typeAndThen(box, 'd', () => press(box, 'Enter', { metaKey: true }), { committed });
    await act(async () => {});
    expect(onSave.mock.calls).toEqual([['the first word']]);
  });
});

it('sends the last letter in a bot DM', async () => {
  const onSend = vi.fn(async () => undefined);
  render(<LocaleProvider locale="en"><BotDmComposer botId="inbox" botName="Inbox" onSend={onSend} /></LocaleProvider>);
  const box = within(screen.getByTestId('bot-dm-composer')).getByRole<HTMLTextAreaElement>('textbox');
  typePlain(box, 'Include the earlier resul');
  typePlain(box, 't', () => press(box, 'Enter'));
  await act(async () => {});
  expect(onSend.mock.calls.map(call => (call as unknown[])[0])).toEqual(['Include the earlier result']);
  expect(box).toHaveValue('');
});

it('sends once when Enter comes twice', async () => {
  const { deliver, box } = await openRoom(ROOMS.conversation);
  typeAndThen(box, 'only once', () => { press(box, 'Enter'); press(box, 'Enter'); });
  await act(async () => {});
  expect(texts(deliver)).toEqual(['only once']);
});

it('takes a card pasted right before Enter along', async () => {
  const { deliver, box } = await openRoom(ROOMS.conversation);
  typeInlineComposer(box, 'Read this');
  act(() => { paste(box, manyLines); press(box, 'Enter'); });
  await act(async () => {});
  expect(deliver.mock.calls[0]![0].parts.pastes).toEqual([expect.objectContaining({ text: manyLines })]);
});

it('does not send a card taken off right before Enter', async () => {
  const { deliver, box } = await openRoom(ROOMS.conversation);
  typeInlineComposer(box, 'Without it');
  act(() => { paste(box, manyLines); });
  const chip = screen.getByTestId('room-chips');
  act(() => { within(chip).getByRole('button', { name: /remove/i }).click(); press(box, 'Enter'); });
  await act(async () => {});
  expect(deliver.mock.calls[0]![0]).toMatchObject({ text: 'Without it', parts: { pastes: [] } });
});

it('keeps the whole draft of a failed send, and a retry is the same send', async () => {
  const deliver = vi.fn<Deliver>().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined);
  const { box } = await openRoom(ROOMS.conversation, deliver);
  typeInlineComposer(box, 'keep thi');
  typeAndThen(box, 's', () => press(box, 'Enter'));
  await waitFor(() => expect(screen.getByTestId('room-retry')).toBeEnabled());
  expect(box).toHaveTextContent('keep this');
  expect(readDraft(ROOMS.conversation).text).toBe('keep this');
  await act(async () => { screen.getByTestId('room-retry').click(); });
  expect(texts(deliver)).toEqual(['keep this', 'keep this']);
  expect(deliver.mock.calls[1]![0].clientKey).toBe(deliver.mock.calls[0]![0].clientKey);
  expect(readDraft(ROOMS.conversation).text).toBe('');
});

it('keeps the last letter with its conversation when another one opens', async () => {
  const { deliver, box, rerender } = await openRoom(ROOMS.conversation);
  typeInlineComposer(box, 'for this roo');
  typeAndThen(box, 'm', () => { rerender(room(ROOMS.other, deliver)); });
  await act(async () => {});
  expect(readDraft(ROOMS.conversation).text).toBe('for this room');
  expect(readDraft(ROOMS.other).text).toBe('');
  expect(box).toHaveTextContent('');
});

it('keeps the caret in place when a letter lands right after a render', async () => {
  // The letter arrives when React has put a render on screen but has not run
  // its effects yet: effect cleanups run first of all. The box used to take
  // that render for a change from outside and wrote the whole text again.
  let editor!: LexicalEditor;
  function Quick() {
    const composer = useScopeComposer(ROOMS.conversation, async () => undefined);
    const typed = useRef(false);
    useEffect(() => () => {
      if (typed.current) return;
      typed.current = true;
      editor.update(() => { $getRoot().getFirstDescendant<TextNode>()!.select(0, 0).insertText('q'); }, { discrete: true });
    }, [composer.text]);
    return <ImComposer rich composer={composer} upload={null} placeholder="Message" testId="quick" retryTestId="quick-retry" failedLabel="" sendLabel="Send" retryLabel="" />;
  }
  render(<LocaleProvider locale="en"><Quick /></LocaleProvider>);
  await act(async () => {});
  const box = screen.getByTestId('quick-input');
  editor = (box as unknown as { __lexicalEditor: LexicalEditor }).__lexicalEditor;
  typeInlineComposer(box, 'uick');
  await act(async () => {});
  expect(box).toHaveTextContent('quick');
  expect(readDraft(ROOMS.conversation).text).toBe('quick');
  expect(editor.read(() => { const selection = $getSelection(); return $isRangeSelection(selection) ? selection.anchor.offset : null; })).toBe(1);
});
