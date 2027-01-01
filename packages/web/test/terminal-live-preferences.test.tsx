import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render } from '@testing-library/react';
import { DEFAULT_TERMINAL_PREFERENCES } from '@gian/shared';
import type { TerminalWire } from '../src/components/terminal-wire.js';

const xtermState = vi.hoisted(() => ({
  instances: [] as Array<{
    options: Record<string, unknown>;
    cols: number;
    rows: number;
    disposed: boolean;
    did: string[];
    type: (data: string) => void;
    /** What it still has to draw, one after the other. */
    drawn: Array<() => void>;
  }>,
  openLink: null as null | ((event: MouseEvent, url: string) => void),
}));

vi.mock('@xterm/xterm', () => ({
  Terminal: class MockTerminal {
    options: Record<string, unknown>;
    _core = { viewport: { syncScrollArea() {} } };
    cols = 80;
    rows = 24;
    disposed = false;
    did: string[] = [];
    drawn: Array<() => void> = [];
    type = (_data: string): void => {};

    constructor(options: Record<string, unknown>) {
      this.options = { ...options };
      xtermState.instances.push(this);
    }

    loadAddon(): void {}
    open(): void {}
    onData(listener: (data: string) => void): { dispose(): void } { this.type = listener; return { dispose() {} }; }
    write(data: string | Uint8Array, then?: () => void): void {
      if (data.length > 0) this.did.push(typeof data === 'string' ? data : new TextDecoder().decode(data));
      if (then) this.drawn.push(then);
    }
    resize(cols: number, rows: number): void { this.cols = cols; this.rows = rows; this.did.push(`${cols}x${rows}`); }
    reset(): void { this.did.push('reset'); }
    dispose(): void { this.disposed = true; }
  },
}));

vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class MockFitAddon { fit(): void {} },
}));

vi.mock('@xterm/addon-web-links', () => ({
  WebLinksAddon: class MockWebLinksAddon {
    constructor(open: (event: MouseEvent, url: string) => void) { xtermState.openLink = open; }
  },
}));

import { Terminal } from '../src/components/Terminal.js';

/** jsdom has no layout: every element is on the screen, until one says that it isn't. */
let onScreen = true;

describe('Terminal live preferences', () => {
  beforeEach(() => {
    xtermState.instances.length = 0;
    onScreen = true;
    vi.spyOn(HTMLElement.prototype, 'getClientRects').mockImplementation(() => (onScreen ? [{}] : []) as unknown as DOMRectList);
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it('updates xterm options without replacing the xterm instance or respawning its PTY', () => {
    const spawn = vi.fn();
    const wire: TerminalWire = {
      sendInput: vi.fn(),
      sendResize: vi.fn(),
      requestReplay: vi.fn(),
      spawn,
      subscribe: vi.fn(() => vi.fn()),
    };
    const view = render(
      <Terminal
        instanceKey="term:one"
        wire={wire}
        preferences={{ ...DEFAULT_TERMINAL_PREFERENCES }}
      />,
    );

    expect(xtermState.instances).toHaveLength(1);
    expect(spawn).toHaveBeenCalledTimes(1);

    view.rerender(
      <Terminal
        instanceKey="term:one"
        wire={wire}
        preferences={{
          ...DEFAULT_TERMINAL_PREFERENCES,
          font_size: 17,
          cursor_blink: false,
          scrollback_lines: 10_000,
        }}
      />,
    );

    expect(xtermState.instances).toHaveLength(1);
    expect(xtermState.instances[0]?.options).toMatchObject({
      fontSize: 17,
      cursorBlink: false,
      scrollback: 10_000,
    });
    expect(xtermState.instances[0]?.disposed).toBe(false);
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it('takes the colours of a theme picked while it is open', async () => {
    const wire: TerminalWire = { sendInput: vi.fn(), sendResize: vi.fn(), requestReplay: vi.fn(), spawn: vi.fn(), subscribe: vi.fn(() => vi.fn()) };
    render(<Terminal instanceKey="term:theme" wire={wire} preferences={{ ...DEFAULT_TERMINAL_PREFERENCES }} />);
    const { options } = xtermState.instances[0]!;
    // Two themes of one mode differ in the skin, two custom themes only in the style.
    const picks = [() => { document.body.dataset.theme = 'dark'; }, () => { document.body.dataset.skin = 'basalt'; }, () => { document.body.dataset.accent = 'moss'; }, () => document.body.style.setProperty('--text', '#f8f8f8')];
    for (const pick of picks) {
      const before = options.theme;
      await act(async () => { pick(); await Promise.resolve(); });
      expect(options.theme).not.toBe(before);
    }
    delete document.body.dataset.theme;
    delete document.body.dataset.skin;
    delete document.body.dataset.accent;
    document.body.removeAttribute('style');
  });

  it('refits and forwards a changed PTY size when the packaged window resizes', () => {
    const sendResize = vi.fn();
    const wire: TerminalWire = {
      sendInput: vi.fn(),
      sendResize,
      requestReplay: vi.fn(),
      spawn: vi.fn(),
      subscribe: vi.fn(() => vi.fn()),
    };
    render(
      <Terminal
        instanceKey="term:resize"
        wire={wire}
        preferences={{ ...DEFAULT_TERMINAL_PREFERENCES }}
      />,
    );
    const before = sendResize.mock.calls.length;
    xtermState.instances[0]!.cols = 101;

    act(() => window.dispatchEvent(new Event('resize')));

    expect(sendResize).toHaveBeenCalledTimes(before + 1);
    expect(sendResize).toHaveBeenLastCalledWith(101, 24);

    // Out of sight it has no size, and the shell keeps the one it has.
    onScreen = false;
    xtermState.instances[0]!.cols = 10;
    act(() => window.dispatchEvent(new Event('resize')));
    expect(sendResize).toHaveBeenCalledTimes(before + 1);
  });

  it('waits for its own font, which it measures once, and not for ever', async () => {
    vi.useFakeTimers();
    let came = false, letCome!: () => void, refuse!: () => void;
    const load = vi.fn((_font: string, _letter: string) => new Promise<void>((resolve, reject) => { letCome = resolve; refuse = reject as () => void; }));
    Object.defineProperty(document, 'fonts', { configurable: true, value: { check: () => came, load } });
    try {
      const wire = (): TerminalWire => ({ sendInput: vi.fn(), sendResize: vi.fn(), requestReplay: vi.fn(), spawn: vi.fn(), subscribe: vi.fn(() => vi.fn()) });
      const open = (key: string, its = wire()) => { const view = render(<Terminal instanceKey={key} wire={its} preferences={DEFAULT_TERMINAL_PREFERENCES} />); return { ...view, its }; };
      const count = () => xtermState.instances.length;
      const one = open('term:font');
      expect([count(), load.mock.calls.length, load.mock.calls[0]![0]]).toEqual([0, 1, expect.stringMatching(/^13px "JetBrains Mono"/)]);
      // Nobody is told of a size before.
      act(() => window.dispatchEvent(new Event('resize')));
      expect([one.its.spawn, one.its.sendResize].map(sent => vi.mocked(sent!).mock.calls.length)).toEqual([0, 0]);
      await act(async () => { letCome(); });
      expect([count(), vi.mocked(one.its.spawn!).mock.calls.length]).toEqual([1, 1]);
      act(() => { vi.advanceTimersByTime(2000); });
      expect(count()).toBe(1);
      // It can't be had, or doesn't answer: the next best one then.
      open('term:refused');
      await act(async () => { refuse(); });
      expect(count()).toBe(2);
      open('term:silent');
      act(() => { vi.advanceTimersByTime(900); });
      expect(count()).toBe(2);
      act(() => { vi.advanceTimersByTime(200); });
      expect(count()).toBe(3);
      // Closed while it waits: none.
      open('term:closed').unmount();
      await act(async () => { letCome(); vi.advanceTimersByTime(2000); });
      expect(count()).toBe(3);
      // There already: at once.
      came = true;
      load.mockClear();
      open('term:there');
      expect([count(), load.mock.calls.length]).toEqual([4, 0]);
    } finally {
      Reflect.deleteProperty(document, 'fonts');
      vi.useRealTimers();
    }
  });

  it('that comes from another window draws what was said there, each part at its size, and only then goes on', () => {
    let heard!: Parameters<TerminalWire['subscribe']>[0];
    const wire: TerminalWire = { sendInput: vi.fn(), sendResize: vi.fn(), requestReplay: vi.fn(), subscribe: handlers => { heard = handlers; return () => {}; } };
    render(<Terminal instanceKey="term:came" wire={wire} preferences={{ ...DEFAULT_TERMINAL_PREFERENCES }} />);
    const [term] = xtermState.instances;
    const later = () => { while (term!.drawn.length > 0) term!.drawn.shift()!(); };
    expect(wire.requestReplay).toHaveBeenCalledTimes(1);
    term!.did.length = 0;
    const said = new TextEncoder().encode('one two');
    heard.onReplay(said, { alive: true, code: null, signal: null }, [{ cols: 90, rows: 20, until: 3 }, { cols: 60, rows: 30, until: 7 }]);
    heard.onChunk(new TextEncoder().encode(' three'));
    // A program asked its terminal something in it: that was answered long ago.
    term!.type('\x1b[1;1R');
    act(() => window.dispatchEvent(new Event('resize')));
    expect([wire.sendInput, wire.sendResize].map(sent => vi.mocked(sent as () => void).mock.calls.length)).toEqual([0, 0]);
    later();
    expect(term!.did).toEqual(['reset', '90x20', 'one', '60x30', ' two', ' three']);
    expect(wire.sendResize).toHaveBeenCalledTimes(1);
    term!.type('ls');
    expect(wire.sendInput).toHaveBeenCalledTimes(1);
    // Its connection is gone twice in a row: the later replay counts.
    const replay = (text: string, alive = true) => { heard.onReplay(new TextEncoder().encode(text), { alive, code: alive ? null : 3, signal: null }, [{ cols: 60, rows: 30, until: text.length }]); };
    term!.did.length = 0;
    replay('first');
    replay('second');
    replay('third', false);
    later();
    expect(term!.did).toEqual(['reset', '60x30', 'first', 'reset', '60x30', 'third', '\r\n[terminal exit 3]\r\n']);
    // Nobody knows how large it was: as large as it is now.
    term!.did.length = 0;
    heard.onReplay(said, { alive: true, code: null, signal: null }, []);
    later();
    expect(term!.did).toEqual(['reset', 'one two']);
  });

  // The add-on's own way opens an empty window and then sends it to the address: the Mac app refuses that, so nothing opened (v0.8.5).
  it('opens a link as the links of a conversation do', () => {
    const wire: TerminalWire = { sendInput: vi.fn(), sendResize: vi.fn(), requestReplay: vi.fn(), subscribe: vi.fn(() => vi.fn()) };
    const onOpenLink = vi.fn();
    const window_ = vi.spyOn(window, 'open').mockReturnValue(null);
    const at = (onOpen?: typeof onOpenLink) => (
      <Terminal instanceKey="term:links" wire={wire} preferences={DEFAULT_TERMINAL_PREFERENCES} {...(onOpen ? { onOpenLink: onOpen } : {})} />
    );
    const view = render(at(onOpenLink));
    const click = (options: MouseEventInit = {}) => xtermState.openLink!(new MouseEvent('mouseup', { button: 0, ...options }), 'https://example.test/a');
    click();
    expect(onOpenLink).toHaveBeenLastCalledWith('https://example.test/a', false);
    click({ metaKey: true });
    expect(onOpenLink).toHaveBeenLastCalledWith('https://example.test/a', true);
    // Option: the default browser, as everywhere.
    click({ altKey: true });
    expect(onOpenLink).toHaveBeenCalledTimes(2);
    expect(window_).toHaveBeenLastCalledWith('https://example.test/a', '_blank', 'noopener,noreferrer');
    // Without a Browser of its own (a plain web page): a window with the address from the start.
    view.rerender(at());
    window_.mockClear();
    click();
    expect(window_.mock.calls).toEqual([['https://example.test/a', '_blank', 'noopener,noreferrer']]);
    window_.mockRestore();
  });
});
