/**
 * v0.8.2 WS-3c: Automations and Connectors on the Settings shell's
 * List-detail variant (shared title row, header buttons on it). The Company
 * IM re-skin tests left with the page in v0.8.4.
 */
import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import type { SystemConfig } from '@gian/shared';
import { ListDetailHeaderActions } from '../src/automations8/settings-frame.js';
import { ContextMenuProvider } from '../src/components/ContextMenu.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { SettingsView } from '../src/settings/SettingsView.js';
import type { SettingsHost } from '../src/settings/host.js';
import { settingsItem } from '../src/settings/registry.js';
import { ListDetail } from '../src/ui/index.js';
import { PageSlotsContext } from '../src/workbench/page-slots.js';

function inApp(node: ReactNode) {
  return <LocaleProvider locale="en"><ContextMenuProvider>{node}</ContextMenuProvider></LocaleProvider>;
}

const onClick = vi.fn();
function PageWithActions({ name }: { name: string }) {
  return (
    <div data-testid={`${name}-body`}>
      <ListDetailHeaderActions testId={`${name}-inline`} add={{ label: `New ${name}`, name: `Add to ${name}`, testId: 'add', onClick }}>
        <button type="button">Filter</button>
      </ListDetailHeaderActions>
    </div>
  );
}

const host: SettingsHost = {
  renderAgents: () => null,
  renderAutomations: () => <PageWithActions name="automations" />,
  renderConnectors: () => <PageWithActions name="connectors" />,
};

function renderSection(section: 'automations' | 'connectors') {
  render(inApp(
    <SettingsView location={{ section }} config={{} as SystemConfig} patch={vi.fn()} onNavigate={vi.fn()} host={host} />,
  ));
}

describe('Settings › Automations and Connectors on the List-detail variant (WS-3c)', () => {
  it('registers both as List-detail pages with a description and no own header', () => {
    for (const key of ['automations', 'connectors'] as const) {
      const item = settingsItem(key);
      expect(item.header).toBe('list-detail');
      expect(item.ownHeader).toBeFalsy();
      expect(item.descriptionKey).toBe(`settings8.desc.${key}`);
    }
  });

  it.each([
    ['automations', 'Automations', 'Scheduled prompts for your bots and sessions.'],
    ['connectors', 'Connectors', 'What sends events to your bots, and MCP servers for your agents.'],
  ] as const)('%s: the shell draws the title row and the page puts its buttons on it', async (section, title, description) => {
    renderSection(section);
    const heading = screen.getByRole('heading', { level: 1, name: title });
    const header = heading.closest('header')!;
    expect(header).toHaveTextContent(description);
    await waitFor(() => expect(within(header).getByRole('button', { name: `New ${section}` })).toBeInTheDocument());
    expect(screen.queryByTestId(`${section}-inline`)).toBeNull();
    expect(screen.getByTestId('settings-page')).toHaveAttribute('data-header', 'list-detail');
  });

  it('keeps the buttons inline when a page is rendered outside the Settings shell', () => {
    render(inApp(<PageWithActions name="automations" />));
    expect(within(screen.getByTestId('automations-inline')).getByRole('button', { name: 'New automations' })).toBeInTheDocument();
  });

  it('opened from the rail: the "+" is beside the sidebar’s title, by its whole name, and the rest over the list', () => {
    const [actions, head, list] = ['actions', 'head', 'list'].map(id => Object.assign(document.body.appendChild(document.createElement('div')), { id })) as [HTMLElement, HTMLElement, HTMLElement];
    render(inApp(
      <PageSlotsContext.Provider value={{ actions, head, list }}>
        <PageWithActions name="automations" />
        <ListDetail list={<a href="#one">One</a>} detail={<p>About one</p>} listLabel="Automations" />
      </PageSlotsContext.Provider>,
    ));
    const add = within(actions).getByRole('button', { name: 'Add to automations' });
    expect([add.textContent, add.title]).toEqual(['', 'Add to automations']);
    add.click();
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(head).toHaveTextContent('Filter');
    expect(within(list).getByRole('navigation', { name: 'Automations' })).toHaveTextContent('One');
    expect(screen.getByText('About one').closest('.page-detail')!.parentElement).not.toBe(list);
    for (const node of [actions, head, list]) node.remove();
  });
});
