import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render } from '@testing-library/react';
import { DEFAULT_TERMINAL_PREFERENCES } from '@gian/shared';
import type { TerminalWire } from '../src/components/terminal-wire.js';

const xtermState = vi.hoisted(() => ({
  instances: [] as Array<{
    options: Record<string, unknown>;
    cols: number;
    rows: number;
    disposed: boolean;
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

    constructor(options: Record<string, unknown>) {
      this.options = { ...options };
      xtermState.instances.push(this);
    }

    loadAddon(): void {}
    open(): void {}
    onData(): { dispose(): void } { return { dispose() {} }; }
    write(): void {}
    reset(): void {}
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

describe('Terminal live preferences', () => {
  beforeEach(() => {
    xtermState.instances.length = 0;
  });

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
