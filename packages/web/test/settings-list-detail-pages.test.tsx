/**
 * v0.8.2 WS-3c: Automations and Connectors on the Settings shell's
 * List-detail variant (shared title row, header buttons on it), and the
 * Company IM re-skin ("Who can see what" as a disclosure, danger zone last).
 */
import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import type { SystemConfig } from '@gian/shared';
import { ListDetailHeaderActions } from '../src/automations8/settings-frame.js';
import { CompanyImProvider, createMockCompanyImApi, type MockCompanyImOptions } from '../src/company-im/index.js';
import { CompanyImSettingsPage } from '../src/company-im/settings/CompanyImSettingsPage.js';
import { ContextMenuProvider } from '../src/components/ContextMenu.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { SettingsView } from '../src/settings/SettingsView.js';
import type { SettingsHost } from '../src/settings/host.js';
import { settingsItem } from '../src/settings/registry.js';

function inApp(node: ReactNode) {
  return <LocaleProvider locale="en"><ContextMenuProvider>{node}</ContextMenuProvider></LocaleProvider>;
}

function PageWithActions({ name }: { name: string }) {
  return (
    <div data-testid={`${name}-body`}>
      <ListDetailHeaderActions testId={`${name}-inline`}>
        <button type="button">New {name}</button>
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
    ['connectors', 'Connectors', 'MCP servers and inbound webhooks your agents share.'],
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
});

function mountCompanyIm(options: MockCompanyImOptions) {
  render(<CompanyImProvider api={createMockCompanyImApi(options)}><CompanyImSettingsPage defaultDeviceLabel="Studio MacBook Pro" /></CompanyImProvider>);
}

describe('Settings › Company IM re-skin (WS-3c, audit S-15)', () => {
  it('folds "Who can see what" into a closed disclosure while not enrolled', async () => {
    mountCompanyIm({ scenario: 'unenrolled' });
    await screen.findByTestId('coim-setup');
    const disclosure = screen.getByTestId('coim-visibility');
    expect(disclosure.tagName).toBe('DETAILS');
    expect(disclosure).not.toHaveAttribute('open');
    expect(within(disclosure).getByText('Who can see what')).toBeInTheDocument();
  });

  it('opens the disclosure under the enroll form, which says to read it', async () => {
    mountCompanyIm({ scenario: 'unenrolled' });
    (await screen.findByTestId('coim-setup')).click();
    await waitFor(() => expect(screen.getByTestId('coim-visibility')).toHaveAttribute('open'));
  });

  it('puts the Leave danger zone last, after the disclosure, when enrolled', async () => {
    mountCompanyIm({});
    const danger = await screen.findByTestId('coim-danger-zone');
    const sections = [...screen.getByTestId('coim-page').querySelectorAll(':scope > .ui-section')];
    expect(sections.at(-1)).toBe(danger);
    expect(screen.getByTestId('coim-visibility').compareDocumentPosition(danger) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(danger).getByTestId('coim-disconnect')).toBeInTheDocument();
    expect(within(danger).getByTestId('coim-remove')).toBeInTheDocument();
  });
});
