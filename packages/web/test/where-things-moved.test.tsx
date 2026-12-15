// "Where things moved" (0.8 M8, design-v1 screen 0): the first-run sheet for
// people coming from 0.7, and the way back to it from Settings › General.
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SystemConfig } from '@gian/shared';
import { LocaleProvider } from '../src/i18n/index.js';
import { WhereThingsMovedSheet } from '../src/onboarding/WhereThingsMoved.js';
import {
  WHERE_MOVED_SEEN_KEY,
  openWhereThingsMoved,
  shouldOfferWhereThingsMoved,
} from '../src/onboarding/where-things-moved.js';
import { GeneralPage } from '../src/settings/pages/GeneralPage.js';
import { IDE_LAYOUT_STORAGE_KEY } from '../src/workbench/use-ide-layout.js';

const inApp = (node: React.ReactNode) => <LocaleProvider locale="en">{node}</LocaleProvider>;

beforeEach(() => { localStorage.clear(); });

describe('who is offered the sheet', () => {
  it('is not offered on a fresh install (no 0.7 layout): Getting started covers that', () => {
    expect(shouldOfferWhereThingsMoved()).toBe(false);
  });

  it('is offered once to someone with a 0.7 layout, until they close it', () => {
    localStorage.setItem(IDE_LAYOUT_STORAGE_KEY, JSON.stringify({ sidebar: { view: 'messages' } }));
    expect(shouldOfferWhereThingsMoved()).toBe(true);
    localStorage.setItem(WHERE_MOVED_SEEN_KEY, '1');
    expect(shouldOfferWhereThingsMoved()).toBe(false);
  });
});

describe('the sheet', () => {
  it('maps the 11 places of screen 0 and says where MCP servers went (I3)', () => {
    render(inApp(<WhereThingsMovedSheet />));
    expect(screen.queryByTestId('where-moved')).toBeNull();
    act(() => openWhereThingsMoved());
    const sheet = screen.getByRole('dialog', { name: 'Where things moved' });
    expect(sheet).toHaveAttribute('aria-modal', 'true');
    for (let n = 1; n <= 11; n++) expect(screen.getByTestId(`where-moved-row-${n}`)).toBeInTheDocument();
    expect(screen.getByTestId('where-moved-row-1')).toHaveTextContent('IM | Bots');
    expect(screen.getByTestId('where-moved-row-7')).toHaveTextContent('Settings › Connectors & MCP');
    expect(screen.getByTestId('where-moved-row-10')).toHaveTextContent('[Browser] [Terminal] [Preview]');
    expect(screen.getByTestId('where-moved-row-11')).toHaveTextContent('Settings… ⌘,');
    expect(screen.getByTestId('where-moved-mcp')).toHaveTextContent(/no longer reads MCP servers set up only inside an agent’s own CLI/);
    expect(screen.getByTestId('where-moved-done')).toHaveFocus();
  });

  it('"Got it" closes it and remembers', async () => {
    const user = userEvent.setup();
    render(inApp(<WhereThingsMovedSheet />));
    act(() => openWhereThingsMoved());
    await user.click(screen.getByTestId('where-moved-done'));
    expect(screen.queryByTestId('where-moved')).toBeNull();
    expect(localStorage.getItem(WHERE_MOVED_SEEN_KEY)).toBe('1');
  });

  it('Esc and the scrim close it too', async () => {
    const user = userEvent.setup();
    render(inApp(<WhereThingsMovedSheet />));
    act(() => openWhereThingsMoved());
    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('where-moved')).toBeNull();
    act(() => openWhereThingsMoved());
    await user.click(screen.getByTestId('where-moved-scrim'));
    expect(screen.queryByTestId('where-moved')).toBeNull();
  });

  it('opens again from Settings › General', async () => {
    const user = userEvent.setup();
    localStorage.setItem(WHERE_MOVED_SEEN_KEY, '1');
    const config = { workspace_root: '/Users/owner/Workspace' } as unknown as SystemConfig;
    render(inApp(<><GeneralPage config={config} onOpenLegacy={vi.fn()} /><WhereThingsMovedSheet /></>));
    await user.click(screen.getByTestId('settings8-where-moved'));
    expect(screen.getByTestId('where-moved')).toBeInTheDocument();
  });
});
