/**
 * 0.8 Settings full view (M10, mock 7) and the Avatar popover items
 * (mock 1 `--avatar`): the navigation-only sidebar, the section pages, the
 * 0.7.7 pages carried over, the section slots, and Theme / Accent / Edit
 * (without Agent usage, which lives in the toolbar).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState, type ReactNode } from 'react';
import type { SystemConfig } from '@gian/shared';
import { AvatarQuickPopover } from '../src/components/shell/AvatarQuickPopover.js';
import { ContextMenuProvider } from '../src/components/ContextMenu.js';
import type { TabDescription } from '../src/components/shell/Workbench.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { SettingsNav, SettingsView } from '../src/settings/SettingsView.js';
import {
  generalMorePages,
  locationForLegacy,
  registerSettingsPage,
  type SettingsLocation,
} from '../src/settings/registry.js';
import { getV08Prefs, resetV08Prefs } from '../src/settings/prefs-adapter.js';
import { IdeShell } from '../src/workbench/IdeShell.js';
import { useIdeLayout } from '../src/workbench/use-ide-layout.js';

function inApp(node: ReactNode) {
  return <LocaleProvider locale="en"><ContextMenuProvider>{node}</ContextMenuProvider></LocaleProvider>;
}

const config = { workspace_root: '/Users/owner/Workspace', theme: 'warm', accent: 'ember' } as unknown as SystemConfig;

function Settings({ initial = { section: 'general', legacy: null } as SettingsLocation, renderConnectors }: {
  initial?: SettingsLocation;
  renderConnectors?: () => ReactNode;
}) {
  const [location, setLocation] = useState<SettingsLocation>(initial);
  return (
    <>
      <SettingsNav active={location.section} onSelect={section => setLocation({ section, legacy: null })} />
      <SettingsView
        location={location}
        config={config}
        patch={vi.fn()}
        onNavigate={setLocation}
        renderLegacy={key => <div data-testid={`legacy-${key}`}>legacy {key}</div>}
        renderAgents={() => <div data-testid="agents-page">agents</div>}
        {...(renderConnectors ? { renderConnectors } : {})}
      />
    </>
  );
}

afterEach(() => { resetV08Prefs(); });

describe('Settings full view (0.8 M10)', () => {
  it('lists the mock-7 sections in order, navigation only, and titles the main area', async () => {
    const user = userEvent.setup();
    render(inApp(<Settings />));
    const nav = screen.getByTestId('settings8-nav');
    expect(within(nav).getAllByRole('button').map(button => button.textContent)).toEqual([
      'General', 'Appearance', 'Chat', 'Agents & Usage', 'Automations', 'Connectors & MCP', 'Remote & Devices', 'Company IM', 'Profile',
    ]);
    expect(screen.getByTestId('settings8-nav-general')).toHaveAttribute('aria-current', 'page');
    expect(screen.getByTestId('settings-page')).toHaveAttribute('data-section', 'general');
    await user.click(screen.getByTestId('settings8-nav-chat'));
    expect(screen.getByTestId('settings-page')).toHaveTextContent('Chat');
    // Chat carries the 0.7.7 Chat page (I7 translation pair + botExchangeCap).
    expect(screen.getByTestId('legacy-chat')).toBeInTheDocument();
    await user.click(screen.getByTestId('settings8-nav-remote'));
    expect(screen.getByTestId('legacy-remote')).toBeInTheDocument();
    await user.click(screen.getByTestId('settings8-nav-agents'));
    expect(screen.getByTestId('agents-page')).toBeInTheDocument();
  });

  it('General: Default Workspace (from the Host config, changeable) and pinned folders, typed in a browser', async () => {
    const user = userEvent.setup();
    render(inApp(<Settings />));
    expect(screen.getByTestId('settings8-default-workspace')).toHaveTextContent('~/Workspace');
    await user.click(screen.getByTestId('settings8-workspace-change'));
    const field = screen.getByRole('textbox', { name: 'Default Workspace' });
    await user.clear(field);
    await user.type(field, '/Users/owner/Code{Enter}');
    expect(screen.getByTestId('settings8-default-workspace')).toHaveTextContent('~/Code');
    expect(getV08Prefs().defaultWorkspace).toBe('/Users/owner/Code');
    await user.click(screen.getByTestId('settings8-pin-add'));
    await user.type(screen.getByRole('textbox', { name: 'Pinned folders' }), '/Users/owner/0.8 mockups{Enter}');
    expect(screen.getByTestId('settings8-pinned')).toHaveTextContent('0.8 mockups');
    await user.click(screen.getByRole('button', { name: 'Unpin 0.8 mockups' }));
    expect(getV08Prefs().pinnedFolders).toEqual([]);
  });

  it('keeps every other 0.7.7 page under General › More with a breadcrumb back', async () => {
    const user = userEvent.setup();
    const more = generalMorePages().map(page => page.key);
    expect(more).toEqual(expect.arrayContaining(['files', 'browser', 'openwith', 'keymap', 'notifications', 'account', 'archive']));
    expect(more).not.toContain('appearance');
    expect(more).not.toContain('remote');
    render(inApp(<Settings />));
    await user.click(screen.getByTestId('settings8-more-keymap'));
    expect(screen.getByTestId('legacy-keymap')).toBeInTheDocument();
    expect(screen.getByTestId('settings-page')).toHaveTextContent('General');
    await user.click(screen.getByTestId('settings8-crumb'));
    expect(screen.getByTestId('settings8-general')).toBeInTheDocument();
  });

  it('maps 0.7.7 deep links onto the 0.8 sections', () => {
    expect(locationForLegacy('translation')).toEqual({ section: 'chat', legacy: 'translation' });
    expect(locationForLegacy('remote')).toEqual({ section: 'remote', legacy: 'remote' });
    expect(locationForLegacy('updates')).toEqual({ section: 'general', legacy: 'updates' });
  });

  it('shows the Automations slot, lane 1\'s Company IM page (not the slot), today\'s MCP page under Connectors, and registered pages over both', async () => {
    const user = userEvent.setup();
    render(inApp(<Settings renderConnectors={() => <div>MCP servers</div>} />));
    await user.click(screen.getByTestId('settings8-nav-automations'));
    expect(screen.getByTestId('settings8-slot-automations')).toBeInTheDocument();
    await user.click(screen.getByTestId('settings8-nav-company-im'));
    // 0.8 integration: SettingsBody registers `companyIm` (lane 1), so the
    // M10 view renders that page in the Company IM section instead of the slot.
    expect(screen.queryByTestId('settings8-slot-company-im')).not.toBeInTheDocument();
    expect(screen.getByTestId('legacy-companyIm')).toBeInTheDocument();
    await user.click(screen.getByTestId('settings8-nav-connectors'));
    expect(screen.getByTestId('settings8-connectors-legacy')).toHaveTextContent('MCP servers');
    registerSettingsPage('company-im', () => <div data-testid="lane1-company-im">enroll</div>);
    await user.click(screen.getByTestId('settings8-nav-company-im'));
    expect(screen.getByTestId('lane1-company-im')).toBeInTheDocument();
  });

  it('Profile: display name and the compact Upload | Letter picker with 8 colours', async () => {
    const user = userEvent.setup();
    render(inApp(<Settings initial={{ section: 'profile', legacy: null }} />));
    const picker = screen.getByTestId('avatar-picker');
    expect(within(picker).getByTestId('avatar-mode-letter')).toHaveAttribute('aria-checked', 'true');
    expect(within(picker).getAllByRole('radio').filter(node => node.classList.contains('sw8'))).toHaveLength(8);
    await user.click(screen.getByTestId('avatar-color-teal'));
    expect(getV08Prefs().owner.avatar).toEqual({ kind: 'letter', color: 'teal' });
    await user.type(screen.getByTestId('owner-name'), 'Toyo');
    expect(getV08Prefs().owner.name).toBe('Toyo');
    await user.click(screen.getByTestId('avatar-mode-upload'));
    expect(screen.getByTestId('avatar-choose')).toHaveAttribute('title', 'PNG, JPG or WebP · 5 MB max · saved at 256 × 256');
    const big = new File([new Uint8Array(6 * 1024 * 1024)], 'big.png', { type: 'image/png' });
    await user.upload(screen.getByTestId('avatar-file'), big);
    expect(screen.getByTestId('avatar-picker')).toHaveTextContent('That image is over 5 MB.');
    expect(getV08Prefs().owner.avatar.kind).toBe('letter');
  });
});

describe('IdeShell full view (Settings)', () => {
  function Shell({ full }: { full: boolean }) {
    const ide = useIdeLayout();
    return (
      <>
        <button type="button" data-testid="open-p2" onClick={() => ide.setRightView('terminal')}>p2</button>
        <IdeShell
          ide={ide}
          sidebar={<div data-testid="sidebar-body" />}
          onSelectView={vi.fn()}
          {...(full ? { onSettingsBack: vi.fn() } : {})}
          settingsBackTo="IM · Dev Bot"
          fullView={full ? { sidebar: <div data-testid="full-side" />, main: <div data-testid="full-main" /> } : null}
          workbench={{ describe: () => ({ title: 'tab' }) as TabDescription, renderTab: () => null, renderEmpty: () => null, tabMenu: () => [], stripMenu: () => [], onClose: vi.fn() }}
          rightPanel={<div data-testid="p2-body" />}
        />
      </>
    );
  }

  it('swaps in its sidebar and main, hides Panel 1 and Panel 2, and drops the "…" menu', async () => {
    localStorage.clear();
    const user = userEvent.setup();
    const { rerender } = render(inApp(<Shell full={false} />));
    await user.click(screen.getByTestId('open-p2'));
    expect(screen.getByTestId('right-panel')).not.toHaveAttribute('hidden');
    rerender(inApp(<Shell full />));
    expect(screen.getByTestId('full-side')).toBeInTheDocument();
    expect(screen.queryByTestId('sidebar-body')).toBeNull();
    expect(screen.getByTestId('full-main')).toBeInTheDocument();
    expect(screen.getByTestId('workbench').parentElement).toHaveAttribute('hidden');
    expect(screen.getByTestId('right-panel')).toHaveAttribute('hidden');
    expect(screen.queryByTestId('sidebar-more')).toBeNull();
    expect(screen.getByTestId('settings-back')).toHaveTextContent('Backto IM · Dev Bot');
  });
});

describe('Avatar popover items (mock 1 --avatar)', () => {
  it('changes Theme and Accent through settings.save, omits Agent usage, and jumps to Profile on Edit', async () => {
    const user = userEvent.setup();
    const onPatch = vi.fn();
    const onOpenSettings = vi.fn();
    const onOpenProfile = vi.fn();
    render(inApp(
      <AvatarQuickPopover
        onOpenSettings={onOpenSettings}
        onOpenProfile={onOpenProfile}
        appearance={{ theme: 'warm', accent: 'ember', lightTheme: 'warm', onPatch }}
      />,
    ));
    await user.click(screen.getByTestId('topbar-avatar'));
    expect(screen.getByTestId('avatar-theme-light')).toHaveAttribute('aria-checked', 'true');
    await user.click(screen.getByTestId('avatar-theme-dark'));
    expect(onPatch).toHaveBeenLastCalledWith({ theme: 'dark' });
    await user.click(screen.getByTestId('avatar-theme-auto'));
    expect(onPatch).toHaveBeenLastCalledWith({ theme: 'system' });
    expect(screen.getByTestId('avatar-accent-ember')).toHaveAttribute('aria-checked', 'true');
    await user.click(screen.getByTestId('avatar-accent-teal'));
    expect(onPatch).toHaveBeenLastCalledWith({ accent: 'teal' });
    expect(screen.queryByTestId('avatar-usage')).toBeNull();
    expect(screen.queryByTestId('avatar-usage-empty')).toBeNull();
    expect(screen.getByTestId('avatar-popover')).not.toHaveTextContent(/Agent usage/i);
    await user.click(screen.getByTestId('avatar-edit'));
    expect(screen.queryByTestId('avatar-edit-panel')).toBeNull();
    expect(screen.queryByTestId('avatar-popover')).toBeNull();
    expect(onOpenProfile).toHaveBeenCalledTimes(1);
    expect(onOpenSettings).not.toHaveBeenCalled();
  });

  it('closes the popover and opens Settings directly on Profile even when another Settings tab was previously active', async () => {
    function Harness() {
      const [settingsOpen, setSettingsOpen] = useState(false);
      const [location, setLocation] = useState<SettingsLocation>({ section: 'chat', legacy: 'chat' });
      const navigateSettings = (next: SettingsLocation) => {
        setLocation(next);
        setSettingsOpen(true);
      };
      return (
        <>
          <AvatarQuickPopover
            onOpenSettings={() => setSettingsOpen(true)}
            onOpenProfile={() => navigateSettings({ section: 'profile', legacy: null })}
          />
          {settingsOpen && (
            <>
              <SettingsNav active={location.section} onSelect={section => navigateSettings({ section, legacy: null })} />
              <SettingsView
                location={location}
                config={config}
                patch={vi.fn()}
                onNavigate={navigateSettings}
                renderLegacy={key => <div data-testid={`legacy-${key}`}>legacy {key}</div>}
                renderAgents={() => <div data-testid="agents-page">agents</div>}
              />
            </>
          )}
        </>
      );
    }

    const user = userEvent.setup();
    render(inApp(<Harness />));

    // From closed Settings whose previous tab was Chat, Edit opens directly on Profile.
    await user.click(screen.getByTestId('topbar-avatar'));
    await user.click(screen.getByTestId('avatar-edit'));
    expect(screen.queryByTestId('avatar-popover')).toBeNull();
    expect(screen.getByTestId('settings-page')).toHaveAttribute('data-section', 'profile');
    expect(screen.getByTestId('settings8-nav-profile')).toHaveAttribute('aria-current', 'page');
    expect(screen.getByTestId('settings8-profile')).toBeInTheDocument();

    // Editing display name in Settings › Profile updates the topbar avatar immediately.
    await user.type(within(screen.getByTestId('settings8-profile')).getByTestId('owner-name'), 'Rin');
    expect(screen.getByTestId('topbar-avatar')).toHaveAttribute('title', 'Rin');

    // Switch to another Settings tab, then use avatar Edit again -> switches back to Profile.
    await user.click(screen.getByTestId('settings8-nav-appearance'));
    expect(screen.getByTestId('settings-page')).toHaveAttribute('data-section', 'appearance');
    await user.click(screen.getByTestId('topbar-avatar'));
    expect(screen.getByTestId('avatar-popover')).toHaveTextContent('Rin');
    await user.click(screen.getByTestId('avatar-edit'));
    expect(screen.queryByTestId('avatar-popover')).toBeNull();
    expect(screen.getByTestId('settings-page')).toHaveAttribute('data-section', 'profile');
    expect(screen.getByTestId('settings8-nav-profile')).toHaveAttribute('aria-current', 'page');
  });
});
