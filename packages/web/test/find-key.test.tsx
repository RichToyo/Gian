/** v0.8.4: Cmd+F in a conversation of IM opens its search, and stays with whoever has a use of their own for it. */
import { useRef } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../src/i18n/index.js';
import { ConversationStore } from '../src/conversations/conversation-store.js';
import { fixtureConversations } from '../src/conversations/fixture-conversations.js';
import { createRuntime, HostConversationTab } from '../src/conversations/HostConversations.js';
import { clearScopeMemory } from '../src/conversations/scope-memory.js';
import { useFindKey } from '../src/conversations/use-find-key.js';

Element.prototype.scrollIntoView ??= function scrollIntoView() {};
afterEach(() => { clearScopeMemory(); vi.restoreAllMocks(); });

const FIND = { key: 'f', code: 'KeyF', ...(/mac/i.test(navigator.platform) ? { metaKey: true } : { ctrlKey: true }) };

function page({ active = true, extra = null as React.ReactNode } = {}) {
  const onFind = vi.fn();
  function Page() {
    const root = useRef<HTMLDivElement>(null);
    useFindKey(active, root, onFind);
    return (
      <>
        <input data-testid="elsewhere" />
        <button type="button" data-testid="row">A row in the sidebar</button>
        <div ref={root}><textarea data-testid="composer" /><p data-testid="message">Hello</p></div>
        <div data-testid="panel2-preview"><p data-testid="document">A file</p></div>
        <div data-own-find><p data-testid="files">Files</p></div>
        {extra}
      </>
    );
  }
  render(<Page />);
  return { onFind, press: (id: string | null, over = {}) => fireEvent.keyDown(id ? screen.getByTestId(id) : document.body, { ...FIND, ...over }) };
}

describe('Cmd+F in a conversation', () => {
  it('searches it, from the composer, a message, a row of the sidebar or nowhere', () => {
    const { onFind, press } = page();
    for (const from of ['composer', 'message', 'row', null]) expect(press(from)).toBe(false);
    expect(onFind).toHaveBeenCalledTimes(4);
    // The same letter with other keys is something else.
    press('message', { shiftKey: true });
    press('message', { altKey: true });
    press('message', { metaKey: false, ctrlKey: false });
    expect(onFind).toHaveBeenCalledTimes(4);
  });

  it('leaves the key to another field, a file in Panel 2, and what has a search of its own', () => {
    const { onFind, press } = page();
    for (const from of ['elsewhere', 'document', 'files']) expect(press(from)).toBe(true);
    expect(onFind).not.toHaveBeenCalled();
  });

  it('leaves it to a dialog, and does nothing in a tab that is not in front', () => {
    const dialog = page({ extra: <div role="dialog" aria-modal="true" /> });
    dialog.press('message');
    expect(dialog.onFind).not.toHaveBeenCalled();
    document.body.innerHTML = '';
    const behind = page({ active: false });
    behind.press('message');
    expect(behind.onFind).not.toHaveBeenCalled();
  });

  it('does not take a key somebody used already', () => {
    const { onFind, press } = page();
    screen.getByTestId('message').addEventListener('keydown', event => event.preventDefault());
    press('message');
    expect(onFind).not.toHaveBeenCalled();
  });

  it('on a Mac it is Cmd+F: Ctrl+F stays the caret key of a field, Ctrl+Cmd+F full screen', () => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel');
    const { onFind, press } = page();
    press('composer', { metaKey: false, ctrlKey: true });
    press('composer', { metaKey: true, ctrlKey: true });
    expect(onFind).not.toHaveBeenCalled();
    press('composer', { metaKey: true, ctrlKey: false });
    expect(onFind).toHaveBeenCalledTimes(1);
  });

  it('opens the Search panel of the conversation in front; a second time it selects the words; Escape closes it', async () => {
    const store = new ConversationStore(fixtureConversations());
    store.start();
    await act(async () => { await store.loadDirectory(); });
    render(
      <LocaleProvider>
        <HostConversationTab runtime={createRuntime(store, null)} channelId="build" bots={[]} agentOf={() => null} onOpenWorker={() => {}} onOpenInBots={() => {}} />
      </LocaleProvider>,
    );
    const view = within(await screen.findByTestId('conversation-build'));
    expect(view.queryByTestId('conversation-search-input')).toBeNull();
    fireEvent.keyDown(document.body, FIND);
    const box = await view.findByTestId('conversation-search-input') as HTMLInputElement;
    await waitFor(() => expect(box).toHaveFocus());
    fireEvent.change(box, { target: { value: 'release' } });
    box.setSelectionRange(7, 7);
    box.blur();
    fireEvent.keyDown(document.body, FIND);
    expect(box).toHaveFocus();
    expect([box.selectionStart, box.selectionEnd]).toEqual([0, 7]);
    fireEvent.keyDown(box, { key: 'Escape' });
    if (view.queryByTestId('conversation-search-input')) fireEvent.keyDown(box, { key: 'Escape' });
    await waitFor(() => expect(view.queryByTestId('conversation-search-input')).toBeNull());
  });
});
