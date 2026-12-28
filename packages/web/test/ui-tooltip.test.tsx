/**
 * The one tooltip (v0.8.5): when it shows and goes, what it says, and what it
 * costs. How it looks is the browser's part (harness).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { setKeymapPreferences } from '../src/shortcut-prefs.js';
import { IconButton, named, tip, tipIfCut, TooltipHost, useMenuButton } from '../src/ui/index.js';
import { TIP_DELAY, TIP_WARM } from '../src/ui/Tooltip.js';
import './ui.js';

const wait = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
const over = (element: Element, at: object = {}) => fireEvent.pointerOver(element, { pointerType: 'mouse', ...at });
const leave = (element: Element) => over(element.ownerDocument.body);
const shown = () => screen.queryByRole('tooltip');
const says = () => shown()?.textContent ?? null;
const put = (element: Element, left: number, top: number, width: number, height: number) => { element.getBoundingClientRect = () => new DOMRect(left, top, width, height); };

function Bar({ children }: { children?: React.ReactNode }) {
  return (
    <>
      <div data-testid="row">
        <IconButton icon={<svg data-testid="glyph" />} label="Back" command="navigation.back" />
        <IconButton icon={<svg />} label="Files" hint="Files of this session" />
        <button type="button" disabled {...tip('Nothing to copy')}>Copy</button>
      </div>
      {children}
      <TooltipHost />
    </>
  );
}
const button = (name: string) => screen.getByRole('button', { name });

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] }); vi.advanceTimersByTime(5_000); });
afterEach(() => { vi.useRealTimers(); setKeymapPreferences(undefined); });

describe('when it shows', () => {
  it('after a rest of 150 ms, for the control around what the pointer is on', () => {
    render(<Bar />);
    over(screen.getByTestId('glyph'));
    wait(TIP_DELAY - 10);
    expect(shown()).toBeNull();
    wait(10);
    expect(says()).toBe('Back⌘[');
    leave(button('Back'));
    expect(shown()).toBeNull();
  });

  it('at once on the next control of the row, and after a rest again later', () => {
    render(<Bar />);
    over(button('Back'));
    wait(TIP_DELAY);
    over(button('Files'));
    expect(says()).toBe('Files of this session');
    leave(button('Files'));
    wait(TIP_WARM - 50);
    over(button('Back'));
    expect(says()).toBe('Back⌘[');
    leave(button('Back'));
    wait(TIP_WARM + 10);
    over(button('Files'));
    expect(shown()).toBeNull();
  });

  it('not for a passing pointer, a finger or a drag', () => {
    render(<Bar />);
    over(button('Back'));
    wait(TIP_DELAY - 50);
    leave(button('Back'));
    wait(1_000);
    expect(shown()).toBeNull();
    over(button('Back'), { pointerType: 'touch' });
    wait(1_000);
    expect(shown()).toBeNull();
    over(button('Back'), { buttons: 1 });
    wait(1_000);
    expect(shown()).toBeNull();
  });

  it('for the focus of the keyboard, not of the mouse; a text field has none', () => {
    render(<Bar><input aria-label="Name" {...tip('Your name')} /></Bar>);
    act(() => button('Files').focus());
    wait(1_000);
    expect(shown()).toBeNull();
    fireEvent.keyDown(button('Files'), { key: 'Tab', shiftKey: true });
    act(() => button('Back').focus());
    wait(TIP_DELAY);
    expect(says()).toBe('Back⌘[');
    // A reader hears the keys, which are not in the name.
    expect(button('Back')).toHaveAttribute('aria-describedby', shown()!.id);
    fireEvent.keyDown(button('Back'), { key: 'Tab' });
    act(() => screen.getByRole('textbox').focus());
    wait(1_000);
    expect(shown()).toBeNull();
    expect(button('Back')).not.toHaveAttribute('aria-describedby');
  });

  it('on a greyed control too: that is where the reason is', () => {
    render(<Bar />);
    over(button('Copy'));
    wait(TIP_DELAY);
    expect(says()).toBe('Nothing to copy');
  });
});

describe('when it goes', () => {
  it.each([
    ['a click', () => fireEvent.pointerDown(button('Back'))],
    ['a key', () => fireEvent.keyDown(document.body, { key: 'a' })],
    ['scrolling what it stands in', () => fireEvent.scroll(screen.getByTestId('row'))],
    ['the window losing the focus', () => fireEvent(window, new Event('blur'))],
    ['the pointer leaving the window', () => fireEvent.pointerOut(button('Back'), { relatedTarget: null })],
  ])('%s', (_name, end) => {
    render(<Bar />);
    over(button('Back'));
    wait(TIP_DELAY);
    expect(shown()).toBeInTheDocument();
    end();
    expect(shown()).toBeNull();
    wait(1_000);
    expect(shown()).toBeNull();
  });

  it('stays when something else scrolls', () => {
    render(<Bar><div data-testid="other" /></Bar>);
    over(button('Back'));
    wait(TIP_DELAY);
    fireEvent.scroll(screen.getByTestId('other'));
    expect(shown()).toBeInTheDocument();
  });

  it('with its control, when that goes away under the pointer', async () => {
    const { rerender } = render(<><button type="button" {...tip('Gone soon')}>One</button><TooltipHost /></>);
    over(button('One'));
    wait(TIP_DELAY);
    expect(says()).toBe('Gone soon');
    rerender(<><span>None</span><TooltipHost /></>);
    await act(async () => { await Promise.resolve(); });
    expect(shown()).toBeNull();
  });

  it('while the control has its menu open', () => {
    function Pick() {
      const { button: opens, menu } = useMenuButton(() => [{ id: 'a', label: 'A', onSelect: vi.fn() }], { label: 'Pick' });
      return <><IconButton icon={<svg />} label="Pick" {...opens} />{menu}</>;
    }
    render(<Bar><Pick /></Bar>);
    fireEvent.click(button('Pick'));
    over(button('Pick'));
    wait(1_000);
    expect(shown()).toBeNull();
  });
});

describe('what it says', () => {
  it('the shortcut as it is set, never written by hand', () => {
    render(<Bar />);
    act(() => setKeymapPreferences({ bindings: { 'navigation.back': 'mod+shift+j' } } as never));
    over(button('Back'));
    wait(TIP_DELAY);
    expect(shown()!.querySelector('kbd')).toHaveTextContent('⌘⇧J');
  });

  it('a cut-off text only while it is cut off, and then all of it', () => {
    render(<Bar><p data-testid="name" style={{ overflow: 'hidden' }} {...tipIfCut()}>A long name</p><p data-testid="path" style={{ overflow: 'hidden' }} {...tipIfCut('/all/of/it')}>…/it</p></Bar>);
    const name = screen.getByTestId('name');
    over(name);
    wait(1_000);
    expect(shown()).toBeNull();
    leave(name);
    for (const [id, text] of [['name', 'A long name'], ['path', '/all/of/it']] as const) {
      const cut = screen.getByTestId(id);
      Object.defineProperty(cut, 'scrollWidth', { value: 200 });
      Object.defineProperty(cut, 'clientWidth', { value: 80 });
      over(cut);
      wait(TIP_DELAY);
      expect(says()).toBe(text);
      leave(cut);
    }
  });

  it('the words a narrow pane leaves out, but not those only a screen reader gets', () => {
    render(<Bar><button type="button" data-testid="narrow" {...tipIfCut()}><svg /><span style={{ display: 'none' }}>Threads</span></button><b data-testid="dot" style={{ fontSize: 0 }} {...tipIfCut()}>Paused</b><p data-testid="whole" {...tipIfCut()}>Done<span className="visually-hidden" style={{ overflow: 'hidden' }} data-testid="said">, 3 new</span></p></Bar>);
    over(screen.getByTestId('narrow'));
    wait(TIP_DELAY);
    expect(says()).toBe('Threads');
    leave(screen.getByTestId('narrow'));
    over(screen.getByTestId('dot'));
    wait(TIP_DELAY);
    expect(says()).toBe('Paused');
    leave(screen.getByTestId('dot'));
    Object.defineProperty(screen.getByTestId('said'), 'scrollWidth', { value: 40 });
    over(screen.getByTestId('whole'));
    wait(1_000);
    expect(shown()).toBeNull();
  });

  it('that of what is around when a cut-off text inside is whole', () => {
    render(<Bar><div {...tip('The row')}><b data-testid="inner" {...tipIfCut()}>Name</b></div></Bar>);
    over(screen.getByTestId('inner'));
    wait(TIP_DELAY);
    expect(says()).toBe('The row');
  });

  it('takes over a title the shared package set, and gives an icon its name', () => {
    render(<Bar><button type="button" title="Copy code" data-testid="old"><svg /></button><iframe title="Report" /></Bar>);
    over(screen.getByTestId('old'));
    wait(TIP_DELAY);
    expect(says()).toBe('Copy code');
    expect(screen.getByTestId('old')).not.toHaveAttribute('title');
    expect(screen.getByTestId('old')).toHaveAccessibleName('Copy code');
    over(screen.getByTitle('Report'));
    wait(TIP_DELAY);
    expect(screen.getByTitle('Report')).toBeInTheDocument();
  });

  it('the name for a screen reader comes from the attributes, with or without a tooltip on screen', () => {
    expect(named('Close', 'tab.close')).toEqual({ 'aria-label': 'Close', 'data-tip': 'Close', 'data-tip-key': 'tab.close' });
    expect(tip('Why')).toEqual({ 'aria-description': 'Why', 'data-tip': 'Why' });
    expect(tip(undefined)).toEqual({});
  });
});

describe('where it is and what it costs', () => {
  const height = (px: number) => vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function () { return this.getAttribute('role') === 'tooltip' ? new DOMRect(0, 0, 100, px) : new DOMRect(300, 300, 36, 36); });
  afterEach(() => vi.restoreAllMocks());

  it('over its control with the arrow on its middle; under it at the top edge; beside it in the rail', () => {
    height(33);
    render(<Bar><nav data-tip-side="right"><button type="button" {...named('Home')} /></nav></Bar>);
    over(button('Back'));
    wait(TIP_DELAY);
    expect(shown()!.dataset.side).toBe('above');
    expect([shown()!.style.left, shown()!.style.top, shown()!.style.getPropertyValue('--tip-at')]).toEqual(['268px', '259px', '50px']);
    put(button('Files'), 10, 4, 26, 26);
    over(button('Files'));
    expect(shown()!.dataset.side).toBe('below');
    // Pushed off the edge, its arrow stays on the control.
    expect([shown()!.style.left, shown()!.style.getPropertyValue('--tip-at')]).toEqual(['4px', '19px']);
    over(button('Home'));
    expect(shown()!.dataset.side).toBe('right');
    expect(shown()!.style.left).toBe('344px');
  });

  it('beside the Browser page instead of over it: showing it there would hide the page', () => {
    height(33);
    render(<Bar><div className="browser-viewport" data-testid="page" /></Bar>);
    put(screen.getByTestId('page'), 340, 200, 600, 400);
    over(button('Back'));
    wait(TIP_DELAY);
    expect(shown()!.style.left).toBe('240px');
  });

  it('measures nothing while the pointer moves over a long conversation, and listens in one place', () => {
    const listens = vi.spyOn(Element.prototype, 'addEventListener');
    render(<Bar>{Array.from({ length: 500 }, (_, at) => <p key={at} data-testid={`m${at}`} {...tipIfCut()}>Message {at}</p>)}</Bar>);
    expect(listens.mock.contexts.filter(element => (element as Element).matches('[data-tip], [data-tip-cut]'))).toEqual([]);
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect');
    const wide = vi.spyOn(Element.prototype, 'scrollWidth', 'get');
    const style = vi.spyOn(window, 'getComputedStyle');
    for (let at = 0; at < 500; at += 1) { over(screen.getByTestId(`m${at}`)); vi.advanceTimersByTime(4); }
    expect([rect, wide, style].map(spy => spy.mock.calls.length)).toEqual([0, 0, 0]);
  });
});
