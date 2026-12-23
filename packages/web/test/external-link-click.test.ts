/**
 * 0.8.3 WS-1: the shared link-click handler. Option/Alt + primary click on
 * an absolute http(s) link opens the OS default browser (desktop bridge, or
 * a noopener new tab without it) and cancels the click. Every other click,
 * scheme or relative link passes through untouched.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  externalWebUrl,
  handleLinkClick,
  installLinkClickHandler,
  isOptionPrimaryClick,
  openInDefaultBrowser,
  type ExternalLinkEnvironment,
} from '../src/links/external-link-click.js';

function env(bridge: { openExternalUrl?: (url: string) => Promise<boolean> } | undefined) {
  const openWindow = vi.fn();
  const environment: ExternalLinkEnvironment = { bridge: () => bridge, openWindow };
  return { environment, openWindow };
}

function link(href: string | null, inner = 'label'): { anchor: HTMLAnchorElement; text: HTMLElement } {
  const anchor = document.createElement('a');
  if (href !== null) anchor.setAttribute('href', href);
  const text = document.createElement('span');
  text.textContent = inner;
  anchor.append(text);
  document.body.append(anchor);
  return { anchor, text };
}

function click(init: MouseEventInit = {}): MouseEvent {
  return new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ...init });
}

afterEach(() => {
  document.body.replaceChildren();
  delete window.gianDesktop;
  vi.restoreAllMocks();
});

describe('externalWebUrl (renderer scheme filter)', () => {
  it('accepts absolute http and https URLs in canonical form', () => {
    expect(externalWebUrl('https://example.com/docs?q=1#a')).toBe('https://example.com/docs?q=1#a');
    expect(externalWebUrl('http://example.com')).toBe('http://example.com/');
    expect(externalWebUrl('HTTPS://Example.com/A')).toBe('https://example.com/A');
  });

  it.each([
    'mailto:dev@example.com',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'data:text/html,hi',
    'vscode://file//repo/a.ts',
    'gian://session/1',
    'tel:+100',
    '/relative/path',
    'notes/todo.md',
    '#fragment',
    '//example.com/protocol-relative',
    '',
    '   ',
    null,
    undefined,
  ])('refuses %s', href => {
    expect(externalWebUrl(href)).toBeNull();
  });
});

describe('isOptionPrimaryClick', () => {
  const base = { button: 0, altKey: true, metaKey: false, ctrlKey: false, shiftKey: false };
  it('is true only for Option/Alt + primary button with no other modifier', () => {
    expect(isOptionPrimaryClick(base)).toBe(true);
    expect(isOptionPrimaryClick({ ...base, altKey: false })).toBe(false);
    expect(isOptionPrimaryClick({ ...base, metaKey: true })).toBe(false);
    expect(isOptionPrimaryClick({ ...base, ctrlKey: true })).toBe(false);
    expect(isOptionPrimaryClick({ ...base, shiftKey: true })).toBe(false);
    expect(isOptionPrimaryClick({ ...base, button: 1 })).toBe(false);
    expect(isOptionPrimaryClick({ ...base, button: 2 })).toBe(false);
  });
});

describe('handleLinkClick', () => {
  it('opens an http(s) link through the desktop bridge and cancels the click', async () => {
    const openExternalUrl = vi.fn().mockResolvedValue(true);
    const { environment, openWindow } = env({ openExternalUrl });
    const { text } = link('https://example.com/docs');
    const event = click({ altKey: true });
    const stop = vi.spyOn(event, 'stopPropagation');
    Object.defineProperty(event, 'target', { value: text });
    expect(handleLinkClick(event, environment)).toBe(true);
    expect(event.defaultPrevented).toBe(true);
    expect(stop).toHaveBeenCalled();
    await vi.waitFor(() => expect(openExternalUrl).toHaveBeenCalledWith('https://example.com/docs'));
    expect(openExternalUrl).toHaveBeenCalledTimes(1);
    expect(openWindow).not.toHaveBeenCalled();
  });

  it('falls back to a noopener, noreferrer new tab without the desktop bridge', () => {
    const { environment, openWindow } = env(undefined);
    const uninstall = installLinkClickHandler(document, environment);
    const { anchor } = link('http://example.com/a');
    const notCancelled = anchor.dispatchEvent(click({ altKey: true }));
    uninstall();
    expect(notCancelled).toBe(false);
    expect(openWindow).toHaveBeenCalledWith('http://example.com/a', '_blank', 'noopener,noreferrer');
  });

  it('falls back to a new tab when the bridge has no openExternalUrl', () => {
    const { environment, openWindow } = env({});
    expect(openInDefaultBrowser('https://example.com', environment)).toBe(true);
    expect(openWindow).toHaveBeenCalledWith('https://example.com/', '_blank', 'noopener,noreferrer');
  });

  it('falls back to a new tab when the desktop call is rejected (no handler)', async () => {
    const openExternalUrl = vi.fn().mockRejectedValue(new Error('No handler registered'));
    const { environment, openWindow } = env({ openExternalUrl });
    expect(openInDefaultBrowser('https://example.com/x', environment)).toBe(true);
    await vi.waitFor(() => expect(openWindow).toHaveBeenCalledWith('https://example.com/x', '_blank', 'noopener,noreferrer'));
  });

  it('opens nothing when the main process refuses the URL', async () => {
    const openExternalUrl = vi.fn().mockResolvedValue(false);
    const { environment, openWindow } = env({ openExternalUrl });
    openInDefaultBrowser('https://example.com/x', environment);
    await vi.waitFor(() => expect(openExternalUrl).toHaveBeenCalled());
    await Promise.resolve();
    expect(openWindow).not.toHaveBeenCalled();
  });

  it.each([
    ['no modifier', {}],
    ['Cmd', { altKey: true, metaKey: true }],
    ['Ctrl', { altKey: true, ctrlKey: true }],
    ['Shift', { altKey: true, shiftKey: true }],
    ['middle button', { altKey: true, button: 1 }],
  ])('leaves a %s click untouched', (_name, init) => {
    const openExternalUrl = vi.fn().mockResolvedValue(true);
    const { environment, openWindow } = env({ openExternalUrl });
    const uninstall = installLinkClickHandler(document, environment);
    const { anchor } = link('https://example.com');
    const onClick = vi.fn((event: Event) => event.preventDefault());
    anchor.addEventListener('click', onClick);
    anchor.dispatchEvent(click(init));
    uninstall();
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(openExternalUrl).not.toHaveBeenCalled();
    expect(openWindow).not.toHaveBeenCalled();
  });

  it.each([
    'mailto:dev@example.com',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'data:text/html,hi',
    'vscode://file//repo/a.ts',
    'gian://session/1',
    '/api/files/report.pdf',
    'notes/todo.md',
    '#section',
  ])('never routes an Option-click on %s to the external opener', href => {
    const openExternalUrl = vi.fn().mockResolvedValue(true);
    const { environment, openWindow } = env({ openExternalUrl });
    const uninstall = installLinkClickHandler(document, environment);
    const { anchor } = link(href);
    const onClick = vi.fn((event: Event) => event.preventDefault());
    anchor.addEventListener('click', onClick);
    anchor.dispatchEvent(click({ altKey: true }));
    uninstall();
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(openExternalUrl).not.toHaveBeenCalled();
    expect(openWindow).not.toHaveBeenCalled();
  });

  it('ignores clicks outside links and anchors without an href', () => {
    const openExternalUrl = vi.fn().mockResolvedValue(true);
    const { environment } = env({ openExternalUrl });
    const uninstall = installLinkClickHandler(document, environment);
    const div = document.createElement('div');
    div.textContent = 'https://example.com';
    document.body.append(div);
    div.dispatchEvent(click({ altKey: true }));
    const { anchor } = link(null);
    anchor.dispatchEvent(click({ altKey: true }));
    uninstall();
    expect(openExternalUrl).not.toHaveBeenCalled();
  });

  it('stops the click before bubble listeners and the anchor itself run', async () => {
    const openExternalUrl = vi.fn().mockResolvedValue(true);
    const { environment } = env({ openExternalUrl });
    const uninstall = installLinkClickHandler(document, environment);
    const { anchor, text } = link('https://example.com/inner');
    const onAnchor = vi.fn();
    const onBody = vi.fn();
    anchor.addEventListener('click', onAnchor);
    document.body.addEventListener('click', onBody);
    expect(text.dispatchEvent(click({ altKey: true }))).toBe(false);
    uninstall();
    document.body.removeEventListener('click', onBody);
    expect(onAnchor).not.toHaveBeenCalled();
    expect(onBody).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(openExternalUrl).toHaveBeenCalledWith('https://example.com/inner'));
  });

  it('uses window.gianDesktop by default and window.open without it', async () => {
    const openExternalUrl = vi.fn().mockResolvedValue(true);
    window.gianDesktop = { openExternalUrl };
    const uninstall = installLinkClickHandler();
    const { anchor } = link('https://example.com/default');
    anchor.dispatchEvent(click({ altKey: true }));
    await vi.waitFor(() => expect(openExternalUrl).toHaveBeenCalledWith('https://example.com/default'));
    delete window.gianDesktop;
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    anchor.dispatchEvent(click({ altKey: true }));
    uninstall();
    expect(open).toHaveBeenCalledWith('https://example.com/default', '_blank', 'noopener,noreferrer');
  });

  it('stops listening after uninstall', () => {
    const { environment, openWindow } = env(undefined);
    const uninstall = installLinkClickHandler(document, environment);
    uninstall();
    const { anchor } = link('https://example.com');
    const onClick = vi.fn((event: Event) => event.preventDefault());
    anchor.addEventListener('click', onClick);
    anchor.dispatchEvent(click({ altKey: true }));
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(openWindow).not.toHaveBeenCalled();
  });
});
