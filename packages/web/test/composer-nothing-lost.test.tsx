// v0.8.5: what a text box must never do: lose a letter, a draft or a file,
// send in the middle of a word, or change what was pasted. Every case runs in
// a session and in a conversation, because both have the same box.
import { act, render, screen } from '@testing-library/react';
import { $createRangeSelection, $getRoot, $setSelection, REDO_COMMAND, UNDO_COMMAND, type LexicalEditor } from 'lexical';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@gian/shared';
import { composerDocumentUserText } from '@gian/shared';
import { Composer } from '../src/components/Composer.js';
import { clearComposerCapabilityCaches } from '../src/components/composer/capabilities.js';
import { clearScopeMemory, readDraft, scopeKey, useScopeComposer, type ScopeSend } from '../src/conversations/scope-memory.js';
import { ImComposer } from '../src/im-composer/ImComposer.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { press, typeInlineComposer, typeKeys } from './inline-composer-test-utils.js';

vi.mock('../src/api.js', async original => ({
  ...await original<typeof import('../src/api.js')>(),
  loadProxyModels: vi.fn(async () => []), loadProxyCapabilities: vi.fn(async () => ({})),
  loadSlashCommands: vi.fn(async () => []), loadSessionSlashCommands: vi.fn(async () => []), loadNativeConfig: vi.fn(async () => null),
  imRequest: vi.fn(async () => ({})),
}));

const session = (id: string) => ({
  id, name: id, type: 'coding', workspace_id: 'workspace-1', executor: 'codex', model: 'gpt-5.6-sol', approval_mode: 'ask',
  thinking_effort: 'medium', active_channel: 'web', status: 'done', archived: 0, executor_config: { schemaVersion: 1, values: {} }, native_config_options: [],
  created_at: '2026-07-29T00:00:00.000Z', updated_at: '2026-07-29T00:00:00.000Z',
} as unknown as Session);

interface Box { box: HTMLElement; sent: () => string[]; draft: () => string; show: (place: string) => void }
function openSession(): Box {
  const onSend = vi.fn();
  const element = (id: string) => (
    <LocaleProvider locale="en">
      <Composer session={session(id)} executor="codex" workspaceId="workspace-1" disabled={false} running={false} onSend={onSend} onStop={vi.fn()} onSetMode={vi.fn()} />
    </LocaleProvider>
  );
  const view = render(element('one'));
  let place = 'one';
  return {
    box: screen.getByRole('textbox'),
    sent: () => onSend.mock.calls.map(call => call[0] as string),
    draft: () => {
      const stored = JSON.parse(localStorage.getItem(`gian.composer.draft.v4.${place}`) ?? 'null') as { document?: Parameters<typeof composerDocumentUserText>[0]; text?: string } | null;
      return stored?.text ?? '';
    },
    show: id => { place = id; view.rerender(element(id)); },
  };
}
function Room({ id, deliver }: { id: string; deliver: (input: ScopeSend) => Promise<unknown> }) {
  const composer = useScopeComposer(scopeKey(id, null), deliver);
  return <ImComposer rich composer={composer} upload={async file => ({ path: `/store/${file.name}`, name: file.name, mime: file.type, size: file.size })} placeholder="Message" testId="room" retryTestId="retry" failedLabel="Not sent" sendLabel="Send" retryLabel="Retry" />;
}
function openRoom(): Box {
  const deliver = vi.fn<(input: ScopeSend) => Promise<unknown>>(async () => undefined);
  const element = (id: string) => <LocaleProvider locale="en"><Room id={id} deliver={deliver} /></LocaleProvider>;
  const view = render(element('one'));
  let place = 'one';
  return {
    box: screen.getByTestId('room-input'),
    sent: () => deliver.mock.calls.map(([input]) => input.text),
    draft: () => readDraft(scopeKey(place, null)).text,
    show: id => { place = id; view.rerender(element(id)); },
  };
}
const BOXES: Array<[string, () => Box]> = [['a session', openSession], ['a conversation', openRoom]];

const editorOf = (box: HTMLElement) => (box as HTMLElement & { __lexicalEditor: LexicalEditor }).__lexicalEditor;
const settle = () => act(async () => { await Promise.resolve(); });
/** Lexical starts a new step to undo when a second has passed. */
async function pause(): Promise<void> {
  vi.setSystemTime(Date.now() + 2000);
  await settle();
}
function undo(box: HTMLElement) { act(() => { editorOf(box).dispatchCommand(UNDO_COMMAND, undefined); }); }
function redo(box: HTMLElement) { act(() => { editorOf(box).dispatchCommand(REDO_COMMAND, undefined); }); }
function compose(box: HTMLElement, type: 'compositionstart' | 'compositionend', data = '') {
  act(() => { box.dispatchEvent(new CompositionEvent(type, { bubbles: true, data })); });
}
/** The box as it stands, one string per line on screen. */
const lines = (box: HTMLElement) => [...box.children].flatMap(block => (block.matches('ul, ol') ? [...block.children] : [block]))
  .flatMap(block => [...block.childNodes].reduce<string[]>((all, node) => {
    if (node.nodeName === 'BR') return [...all, ''];
    return [...all.slice(0, -1), `${all[all.length - 1] ?? ''}${node.textContent ?? ''}`];
  }, ['']));
function paste(box: HTMLElement, data: Record<string, string>, files: File[] = []) {
  act(() => { box.focus(); editorOf(box).update(() => { $getRoot().selectEnd(); }, { discrete: true }); });
  const items = files.map(file => ({ kind: 'file', type: file.type, getAsFile: () => file }));
  const event = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', { value: { items, files, types: Object.keys(data), getData: (type: string) => data[type] ?? '' } });
  act(() => { box.dispatchEvent(event); });
}

beforeEach(() => {
  localStorage.clear();
  clearComposerCapabilityCaches();
  vi.useFakeTimers({ toFake: ['Date'] });
  Object.defineProperties(URL, {
    createObjectURL: { configurable: true, value: vi.fn(() => 'blob:preview') },
    revokeObjectURL: { configurable: true, value: vi.fn() },
  });
});
afterEach(() => { vi.useRealTimers(); clearScopeMemory(); });

describe.each(BOXES)('in %s', (_name, open) => {
  describe('an input method (Chinese, Japanese)', () => {
    it('keeps Enter while a word is being composed, however the browser says so', async () => {
      const { box, sent } = open();
      await settle();
      typeInlineComposer(box, 'ni');
      compose(box, 'compositionstart');
      act(() => press(box, 'Enter', { isComposing: true }));
      // Safari ends the composition first; only the key code still says it.
      act(() => press(box, 'Enter', { keyCode: 229 } as KeyboardEventInit));
      act(() => press(box, 'Enter', { isComposing: true, metaKey: true }));
      expect(sent()).toEqual([]);
      compose(box, 'compositionend', 'hao');
      typeInlineComposer(box, 'hao');
      act(() => press(box, 'Enter'));
      await settle();
      expect(sent()).toEqual(['nihao']);
    });

    it('keeps the Enter that ended a word, also where it comes after the word is finished', async () => {
      const { box, sent } = open();
      await settle();
      compose(box, 'compositionstart');
      typeInlineComposer(box, 'nihongo');
      compose(box, 'compositionend', 'nihongo');
      // Safari: the key that took the word comes last, and only its code says so.
      act(() => press(box, 'Enter', { keyCode: 229 } as KeyboardEventInit));
      await settle();
      expect(sent()).toEqual([]);
      expect(box).toHaveTextContent('nihongo');
      act(() => press(box, 'Enter'));
      await settle();
      expect(sent()).toEqual(['nihongo']);
    });

    it('stores what was composed when you go to another place', async () => {
      const { box, draft, show } = open();
      await settle();
      compose(box, 'compositionstart');
      typeInlineComposer(box, 'nihon');
      compose(box, 'compositionend', 'nihon');
      show('two');
      await settle();
      expect(box.textContent).toBe('');
      show('one');
      await settle();
      expect(box).toHaveTextContent('nihon');
      expect(draft()).toBe('nihon');
    });
  });

  describe('undo and redo', () => {
    it('go back one thought at a time, and forward again', async () => {
      const { box } = open();
      await settle();
      typeKeys(box, 'one');
      await pause();
      typeKeys(box, ' two');
      await pause();
      typeKeys(box, ' three');
      const steps = [box.textContent];
      for (const step of [undo, undo, redo, redo]) { step(box); await settle(); steps.push(box.textContent); }
      expect(steps).toEqual(['one two three', 'one two', 'one', 'one two', 'one two three']);
    });

    it('never bring the words of one place into another', async () => {
      const { box, draft, show } = open();
      await settle();
      typeInlineComposer(box, 'only for one');
      show('two');
      await settle();
      undo(box);
      await settle();
      expect(box.textContent).toBe('');
      expect(draft()).toBe('');
      show('one');
      await settle();
      expect(box).toHaveTextContent('only for one');
    });
  });

  describe('a paste', () => {
    it('from a chat keeps bold words, links and lists', async () => {
      const { box, sent } = open();
      await settle();
      paste(box, {
        'text/plain': 'Plan for today\nfirst\nsecond',
        'text/html': '<meta charset="utf-8"><span><b data-stringify-type="bold">Plan</b><span> for </span><a href="https://example.test/day">today</a></span><ul data-stringify-type="unordered-list"><li>first</li><li>second</li></ul>',
      });
      await settle();
      act(() => press(box, 'Enter'));
      await settle();
      expect(sent()).toHaveLength(1);
      expect(sent()[0]!.replace(/\n+/g, '\n')).toBe('**Plan** for [today](https://example.test/day)\n- first\n- second');
    });

    it('from a word processor is its words, without styles, also when a picture of them comes along', async () => {
      const { box, sent } = open();
      await settle();
      paste(box, {
        'text/plain': 'A paragraph.\nAnother one.',
        'text/html': '<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w="urn:schemas-microsoft-com:office:word"><head><meta name=ProgId content=Word.Document><style><!-- p.MsoNormal { font-size: 12pt } --></style></head><body><!--StartFragment--><p class=MsoNormal><b>A</b> paragraph.<o:p></o:p></p><p class=MsoNormal>Another one.<o:p></o:p></p><!--EndFragment--></body></html>',
      }, [new File(['x'], 'image.png', { type: 'image/png' })]);
      await settle();
      act(() => press(box, 'Enter'));
      await settle();
      expect(sent()).toHaveLength(1);
      expect(sent()[0]!.replace(/\n+/g, '\n')).toBe('**A** paragraph.\nAnother one.');
    });

    it('from a code editor keeps every line and every space, and adds none', async () => {
      const code = 'if (ready) {\n  send(now);\n\n  done();\n}';
      const { box, sent } = open();
      await settle();
      paste(box, {
        'text/plain': code,
        'text/html': '<meta charset="utf-8"><div style="color:#ccc;font-family:Menlo;white-space:pre;"><div><span style="color:#c586c0;">if</span><span> (ready) {</span></div><div><span>  send(now);</span></div><br><div><span>  done();</span></div><div><span>}</span></div></div>',
        'vscode-editor-data': '{"version":1,"mode":"typescript"}',
      });
      await settle();
      expect(lines(box)).toEqual(code.split('\n'));
      act(() => press(box, 'Enter'));
      await settle();
      expect(sent()).toEqual([code]);
    });
  });

  describe('spelling', () => {
    it('is checked by the browser, and a correction from its menu goes in and out with the message', async () => {
      const { box, sent } = open();
      await settle();
      expect(box).toHaveAttribute('spellcheck', 'true');
      typeInlineComposer(box, 'helo world');
      act(() => {
        editorOf(box).update(() => {
          const text = $getRoot().getAllTextNodes()[0]!;
          const word = $createRangeSelection();
          word.anchor.set(text.getKey(), 0, 'text');
          word.focus.set(text.getKey(), 4, 'text');
          $setSelection(word);
        }, { discrete: true });
      });
      const event = new InputEvent('beforeinput', { inputType: 'insertReplacementText', data: null, bubbles: true, cancelable: true });
      Object.defineProperty(event, 'dataTransfer', { value: { types: ['text/plain'], getData: (type: string) => (type === 'text/plain' ? 'hello' : '') } });
      act(() => { box.dispatchEvent(event); });
      await settle();
      act(() => press(box, 'Enter'));
      await settle();
      expect(sent()).toEqual(['hello world']);
    });
  });

  describe('a draft', () => {
    it('stays with its place when you come and go', async () => {
      const { box, show, draft } = open();
      await settle();
      typeInlineComposer(box, 'for one');
      show('two');
      await settle();
      expect(box.textContent).toBe('');
      typeInlineComposer(box, 'for two');
      expect(draft()).toBe('for two');
      show('one');
      await settle();
      expect(box).toHaveTextContent('for one');
      show('two');
      await settle();
      expect(box).toHaveTextContent('for two');
    });
  });
});
