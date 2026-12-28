/** The view shortcuts while the caret is in a message box (v0.8.5), and the caret of each box when you come back. */
import { act, cleanup, render, screen } from '@testing-library/react';
import type { KeymapCommand, SystemConfig } from '@gian/shared';
import { $getRoot, $getSelection, $isElementNode, $isRangeSelection, getEditorPropertyFromDOMNode, type LexicalEditor } from 'lexical';
import { createRef, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { backToBox, clickedElsewhere, leaveBox } from '../src/components/composer/box-caret.js';
import { useAppShortcuts, WHILE_WRITING } from '../src/controllers/use-app-shortcuts.js';
import { RichTextBox, type RichTextBoxHandle } from '../src/im-composer/RichTextBox.js';
import type { OperationDispatcher } from '../src/operations/dispatcher.js';
import { ShortcutsPage } from '../src/settings/pages/ShortcutsPage.js';
import { setKeymapPreferences } from '../src/shortcut-prefs.js';

const onCommand = vi.fn<(command: KeymapCommand) => void>();
const onScope = vi.fn();
const dispatch = vi.fn();

function App({ children }: { children?: ReactNode }) {
  useAppShortcuts({
    authenticated: true, activeSessionId: null, sessionsRef: { current: [] }, ops: { dispatch, dispose: vi.fn(), store: {} } as unknown as OperationDispatcher,
    paletteOpen: false, setPaletteOpen: vi.fn(), onCommand, onScope,
  });
  return <>{children}</>;
}
const Box = ({ value = 'Half a sentence', place = 'one', id = 'box', handle }: { value?: string; place?: string; id?: string; handle?: React.Ref<RichTextBoxHandle> }) =>
  <RichTextBox ref={handle ?? null} place={place} value={value} onChange={() => {}} onSubmit={() => {}} onPaste={() => false} placeholder="Message" testId={id} />;
const box = (id = 'box') => screen.getByTestId(`${id}-input`);
const editorOf = (root: HTMLElement) => getEditorPropertyFromDOMNode(root) as LexicalEditor;

function press(target: HTMLElement, key: string, more: KeyboardEventInit = {}): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { key, metaKey: true, bubbles: true, cancelable: true, ...more });
  act(() => { target.dispatchEvent(event); });
  return event;
}
/** The caret in the words, as a click there puts it. */
function caretAt(root: HTMLElement, offset: number): void {
  act(() => { root.focus(); });
  const words = document.createTreeWalker(root, NodeFilter.SHOW_TEXT).nextNode()!;
  window.getSelection()!.setBaseAndExtent(words, offset, words, offset);
}
/** The caret as the editor has it now; -1 without one. */
const caret = (root: HTMLElement): number => editorOf(root).read('latest', () => {
  const at = $getSelection();
  if (!$isRangeSelection(at)) return -1;
  const node = at.anchor.getNode();
  return $isElementNode(node) ? (at.anchor.offset === 0 ? 0 : $getRoot().getTextContentSize()) : at.anchor.offset;
});

afterEach(() => { cleanup(); setKeymapPreferences(undefined); vi.clearAllMocks(); document.body.innerHTML = ''; });

const KEYS: ReadonlyArray<[KeymapCommand, string, KeyboardEventInit?]> = [
  ['tool.files', '1'], ['tool.diffs', '2'], ['tool.history', '3'], ['tool.sideChat', '4'], ['tool.browser', '5'], ['tool.terminal', '6'],
  ['layout.togglePanel2', 'j'], ['layout.togglePanel3', '∫', { altKey: true, code: 'KeyB' }],
];

describe('the view shortcuts while the caret is in a message box', () => {
  it('has a key for each of them here', () => { expect(new Set(KEYS.map(([command]) => command))).toEqual(WHILE_WRITING); });

  for (const [command, key, more] of KEYS) {
    it(`runs ${command}, and the box keeps its words`, () => {
      render(<App><Box /></App>);
      caretAt(box(), 4);
      const event = press(box(), more?.code === 'KeyB' ? 'b' : key, more);
      expect(onCommand.mock.calls).toEqual([[command]]);
      expect(event.defaultPrevented).toBe(true);
      expect(box().textContent).toBe('Half a sentence');
    });
    it(`leaves ${command} alone while a word of an input method is written`, () => {
      render(<App><Box /></App>);
      press(box(), key, { ...more, isComposing: true });
      press(box(), key, { ...more, keyCode: 229 } as KeyboardEventInit);
      expect(onCommand).not.toHaveBeenCalled();
    });
  }

  it('makes text bold with ⌘B, and the sidebar stays; outside the box it is the sidebar', () => {
    render(<App><Box /><button type="button">Beside</button></App>);
    caretAt(box(), 4);
    press(box(), 'b');
    expect(onCommand).not.toHaveBeenCalled();
    press(screen.getByText('Beside'), 'b');
    expect(onCommand.mock.calls).toEqual([['layout.toggleSidebar']]);
  });

  it('keeps what acts on a session, a tab or Settings out of the box', () => {
    render(<App><Box /></App>);
    for (const [key, more] of [['l', { shiftKey: true }], ['n', {}], [',', {}], ['F2', { metaKey: false }], ['Tab', { metaKey: false, ctrlKey: true }]] as const) press(box(), key, more);
    expect(onCommand).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('is for message boxes: a field, the code editor and the terminal keep the keys', () => {
    render(<App><input data-testid="field" /><textarea data-testid="term" className="xterm-helper-textarea" /><div data-testid="code" className="cm-content" contentEditable suppressContentEditableWarning>code</div></App>);
    Object.defineProperty(screen.getByTestId('code'), 'isContentEditable', { value: true });
    for (const id of ['field', 'term', 'code']) for (const [, key, more] of KEYS) press(screen.getByTestId(id), key, more);
    expect(onCommand).not.toHaveBeenCalled();
  });

  it('does nothing from a box in a dialog', () => {
    render(<App><div aria-modal="true"><Box /></div></App>);
    press(box(), 'j');
    expect(onCommand).not.toHaveBeenCalled();
  });

  it('follows other keys somebody chose, unless the words need them', () => {
    setKeymapPreferences({ preset: 'default', bindings: { 'tool.files': 'mod+shift+9', 'tool.diffs': 'mod+e', 'tool.terminal': 'f8', 'tool.browser': 'g', 'tool.history': 'mod+c', 'tool.sideChat': 'mod+left' } });
    render(<App><Box /></App>);
    press(box(), '9', { shiftKey: true });
    press(box(), 'F8', { metaKey: false });
    expect(onCommand.mock.calls).toEqual([['tool.files'], ['tool.terminal']]);
    press(box(), 'e');
    press(box(), 'g', { metaKey: false });
    press(box(), 'c');
    press(box(), 'ArrowLeft');
    expect(onCommand).toHaveBeenCalledTimes(2);
  });
});

describe('the caret when you come back to a box', () => {
  it('is where it was after the box was gone and drawn again', async () => {
    const handle = createRef<RichTextBoxHandle>();
    const { rerender } = render(<Box handle={handle} />);
    caretAt(box(), 4);
    rerender(<p>Files</p>);
    rerender(<Box handle={handle} />);
    await act(async () => handle.current!.focus());
    expect(caret(box())).toBe(4);
  });

  it('is behind the words when they are others by now', async () => {
    const handle = createRef<RichTextBoxHandle>();
    const { rerender } = render(<Box handle={handle} />);
    caretAt(box(), 4);
    rerender(<p>Files</p>);
    rerender(<Box handle={handle} value="Another window wrote this" />);
    await act(async () => handle.current!.focus());
    expect(caret(box())).toBe('Another window wrote this'.length);
  });

  it('is a place of its own in every conversation the box shows', () => {
    const { rerender } = render(<Box />);
    caretAt(box(), 4);
    rerender(<Box place="two" value="Second draft" />);
    expect(caret(box())).toBe('Second draft'.length);
    caretAt(box(), 2);
    rerender(<Box />);
    expect(caret(box())).toBe(4);
    rerender(<Box place="two" value="Second draft" />);
    expect(caret(box())).toBe(2);
  });

  const Views = ({ files, panel = false }: { files: boolean; panel?: boolean }) => (
    <>
      <div className="wb-view" hidden={files}><Box /><p data-testid="message">A message</p></div>
      <div className="wb-view" hidden={!files}><input data-testid="file" /></div>
      {panel && <input data-testid="panel" />}
    </>
  );

  it('comes back with the view, or when the panel that had the focus goes', async () => {
    const { rerender } = render(<Views files={false} />);
    caretAt(box(), 4);
    leaveBox(box());
    rerender(<Views files />);
    await act(async () => { screen.getByTestId('file').focus(); backToBox(); });
    expect(document.activeElement).toBe(screen.getByTestId('file'));
    rerender(<Views files={false} />);
    await act(async () => backToBox());
    expect(document.activeElement).toBe(box());
    expect(caret(box())).toBe(4);

    act(() => leaveBox(box()));
    rerender(<Views files={false} panel />);
    await act(async () => { screen.getByTestId('panel').focus(); backToBox(); });
    expect(document.activeElement).toBe(screen.getByTestId('panel'));
    rerender(<Views files={false} />);
    await act(async () => backToBox());
    expect(document.activeElement).toBe(box());
    expect(caret(box())).toBe(4);
  });

  it('stays away after a click beside the box', () => {
    render(<Views files={false} />);
    caretAt(box(), 4);
    leaveBox(box());
    act(() => { box().blur(); clickedElsewhere(screen.getByTestId('message')); backToBox(); });
    expect(document.activeElement).toBe(document.body);
  });
});

describe('Settings › Shortcuts', () => {
  it('says what works while you write, and what ⌘B is there', () => {
    render(<ShortcutsPage config={{ keymap: undefined } as unknown as SystemConfig} patch={() => {}} {...{} as Record<string, never>} />);
    expect(screen.getByTestId('settings8-shortcuts-panels').textContent).toContain('These also work while you write a message.');
    expect(screen.getByTestId('settings8-shortcuts-navigation').textContent).toContain('In a message box they make the text bold.');
    expect(screen.getByTestId('settings8-shortcuts-links').textContent).toContain('Also while you write a message.');
  });
});
