// v0.8.5: the row of tools every composer has: "+", formatting, in IM emoji, @, and
// Send with its other ways; the hint under the box; files dropped on the pane.
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Paperclip } from 'lucide-react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ComposerBox, type DroppedFile } from '../src/components/composer/ComposerBox.js';
import { AddButton, forgetFormatting, SendGroup, type SendWay } from '../src/components/composer/write-tools.js';
import { clearScopeMemory, scopeKey, useScopeComposer } from '../src/conversations/scope-memory.js';
import { ImComposer } from '../src/im-composer/ImComposer.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { typeInlineComposer } from './inline-composer-test-utils.js';

const shown = (node: React.ReactNode) => render(<LocaleProvider locale="en">{node}</LocaleProvider>);
beforeEach(() => { localStorage.clear(); forgetFormatting(); });
afterEach(() => clearScopeMemory());

function Room({ id }: { id: string }) {
  const composer = useScopeComposer(scopeKey(id, null), async () => undefined);
  return <ImComposer composer={composer} upload={null} placeholder="Message" testId={id} retryTestId="retry" failedLabel="" sendLabel="Send" retryLabel="" />;
}

describe('the formatting row', () => {
  it('is hidden until its button is pressed, shows in every composer then, and stays for the next window', async () => {
    const user = userEvent.setup();
    const first = shown(<><Room id="one" /><Room id="two" /></>);
    expect(screen.queryByRole('toolbar', { name: 'Format' })).toBeNull();
    typeInlineComposer(screen.getByTestId('one-input'), 'words');
    const button = screen.getByTestId('one-format');
    expect(button).toHaveAccessibleName('Show formatting');
    await user.click(button);
    expect(screen.getAllByRole('toolbar', { name: 'Format' })).toHaveLength(2);
    expect(button).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('two-format')).toHaveAccessibleName('Hide formatting');
    // The words are as they were, and the caret is back with them.
    expect(screen.getByTestId('one-input')).toHaveTextContent('words');
    expect(screen.getByTestId('one-input')).toHaveFocus();
    first.unmount();
    forgetFormatting();
    shown(<Room id="one" />);
    expect(screen.getByRole('toolbar', { name: 'Format' })).toBeInTheDocument();
    await user.click(screen.getByTestId('one-format'));
    expect(screen.queryByRole('toolbar', { name: 'Format' })).toBeNull();
    expect(localStorage.getItem('gian.composer.formatting.v1')).toBe('hidden');
  });
});

describe('"+"', () => {
  it('does the one thing there is to add, and offers a menu when there are more', async () => {
    const user = userEvent.setup();
    const files = vi.fn(), picture = vi.fn();
    const one = { id: 'files', label: 'Files', icon: Paperclip, onSelect: files };
    const view = shown(<AddButton items={[one]} testId="add" />);
    await user.click(screen.getByTestId('add'));
    expect(files).toHaveBeenCalledTimes(1);
    view.rerender(<LocaleProvider locale="en"><AddButton items={[one, { id: 'picture', label: 'Take screenshot', icon: Paperclip, onSelect: picture }]} testId="add" /></LocaleProvider>);
    await user.click(screen.getByTestId('add'));
    expect(files).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('menuitem', { name: 'Take screenshot' }));
    expect(picture).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('menu')).toBeNull();
  });
});

describe('Send', () => {
  const way = (id: string, onSelect = vi.fn()): SendWay => ({ id, label: id, detail: 'why', keys: '↵', onSelect });

  it('is pale and off with nothing to send, and has no caret where there is only one way', () => {
    shown(<SendGroup label="Send" ready={false} />);
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    expect(screen.queryByTestId('composer-send-ways')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull();
  });

  it('its caret offers the other ways, each with its keys', async () => {
    const user = userEvent.setup();
    const queue = vi.fn(), steer = vi.fn();
    shown(<SendGroup label="Send" ready ways={[way('queue', queue), way('steer', steer)]} />);
    await user.click(screen.getByRole('button', { name: 'Other ways to send' }));
    const items = screen.getAllByRole('menuitem');
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveTextContent('↵');
    await user.click(items[1]!);
    expect(steer).toHaveBeenCalledTimes(1);
    expect(queue).not.toHaveBeenCalled();
  });

  it('Stop stands before Send, is no submit, and can’t be pressed twice', async () => {
    const user = userEvent.setup();
    const onStop = vi.fn(), onSubmit = vi.fn((event: React.FormEvent) => event.preventDefault());
    const view = shown(<form onSubmit={onSubmit}><SendGroup label="Send" ready stop={{ stopping: false, onStop }} /></form>);
    expect(screen.getAllByRole('button').map(button => button.getAttribute('aria-label'))).toEqual(['Stop', 'Send']);
    await user.click(screen.getByRole('button', { name: 'Stop' }));
    expect(onStop).toHaveBeenCalledTimes(1);
    expect(onSubmit).not.toHaveBeenCalled();
    view.rerender(<LocaleProvider locale="en"><form><SendGroup label="Send" ready stop={{ stopping: true, onStop }} /></form></LocaleProvider>);
    expect(screen.getByRole('button', { name: 'Stopping…' })).toBeDisabled();
  });
});

describe('the hint under the box', () => {
  it('is there to see while you type, and not read out', () => {
    shown(<Room id="one" />);
    const box = screen.getByTestId('one');
    expect(within(box).getByText('Shift + Enter for a new line')).toHaveAttribute('aria-hidden', 'true');
    expect(box).not.toHaveAttribute('data-typing');
    typeInlineComposer(screen.getByTestId('one-input'), 'a');
    expect(box).toHaveAttribute('data-typing', 'true');
  });
});

describe('files dropped on the pane', () => {
  const folder = new File([''], 'assets');
  const log = new File(['x'], 'build.log', { type: 'text/plain' });
  const transfer = { types: ['Files'], files: [log, folder], items: [log, folder].map(file => ({ kind: 'file', getAsFile: () => file, webkitGetAsEntry: () => ({ isDirectory: file === folder }) })) };
  const pane = (onFiles: ((files: DroppedFile[]) => void) | null) => (
    <main data-composer-pane data-testid="pane"><p>messages</p><ComposerBox testId="box" onSubmit={() => {}} onFiles={onFiles}>words</ComposerBox></main>
  );

  it('go to its composer wherever they land; the pane says so while they are over it', async () => {
    const onFiles = vi.fn();
    shown(<><p>elsewhere</p>{pane(onFiles)}</>);
    fireEvent.dragOver(screen.getByText('messages'), { dataTransfer: transfer });
    expect(document.querySelector('.composer-drop')).toHaveTextContent('Drop');
    // From one child to the next it stays.
    fireEvent.dragLeave(screen.getByText('messages'), { relatedTarget: screen.getByTestId('box') });
    expect(document.querySelector('.composer-drop')).not.toBeNull();
    fireEvent.drop(screen.getByText('messages'), { dataTransfer: transfer });
    expect(onFiles).toHaveBeenCalledTimes(1);
    expect((onFiles.mock.calls[0]![0] as DroppedFile[]).map(({ file, folder: is }) => [file.name, is])).toEqual([['build.log', false], ['assets', true]]);
    expect(document.querySelector('.composer-drop')).toBeNull();
    fireEvent.drop(screen.getByText('elsewhere'), { dataTransfer: transfer });
    expect(onFiles).toHaveBeenCalledTimes(1);
  });

  it('are not for a composer that takes none, and words dragged over are not files', async () => {
    const onFiles = vi.fn();
    const view = shown(pane(null));
    fireEvent.dragOver(screen.getByText('messages'), { dataTransfer: transfer });
    expect(document.querySelector('.composer-drop')).toBeNull();
    view.rerender(<LocaleProvider locale="en">{pane(onFiles)}</LocaleProvider>);
    fireEvent.dragOver(screen.getByText('messages'), { dataTransfer: { types: ['text/plain'], files: [], items: [] } });
    expect(document.querySelector('.composer-drop')).toBeNull();
    fireEvent.dragOver(screen.getByText('messages'), { dataTransfer: transfer });
    fireEvent.dragLeave(screen.getByText('messages'), { relatedTarget: document.body });
    await waitFor(() => expect(document.querySelector('.composer-drop')).toBeNull());
  });
});

it('a drop goes to the pane it lands on, not to the one beside it', () => {
  // A thread in its own pane beside the timeline: each takes only its own.
  const main = vi.fn(), thread = vi.fn();
  shown(<div><section className="cv-col"><p>timeline</p><ComposerBox onSubmit={() => {}} onFiles={main}>a</ComposerBox></section><aside className="right-pane"><p>replies</p><ComposerBox onSubmit={() => {}} onFiles={thread}>b</ComposerBox></aside></div>);
  const data = { types: ['Files'], files: [new File(['x'], 'a.txt')], items: [] };
  act(() => { fireEvent.drop(screen.getByText('replies'), { dataTransfer: data }); });
  expect([main.mock.calls.length, thread.mock.calls.length]).toEqual([0, 1]);
  act(() => { fireEvent.drop(screen.getByText('timeline'), { dataTransfer: data }); });
  expect([main.mock.calls.length, thread.mock.calls.length]).toEqual([1, 1]);
});
