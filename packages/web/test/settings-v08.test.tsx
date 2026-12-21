/**
 * Settings full view (v0.8.2 WS-3a, mockups/settings-shell.html) and the
 * Avatar popover items (mock 1 `--avatar`): the flat grouped sidebar with
 * the profile row, the Form header contract, the 0.7.7 pages carried over
 * under their new items, and Theme / Accent / Edit (without Agent usage,
 * which lives in the toolbar).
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
import { SettingsHeaderActions, SettingsNav, SettingsView } from '../src/settings/SettingsView.js';
import { registerSettingsPage, type SettingsLocation } from '../src/settings/registry.js';
import type { SettingsHost } from '../src/settings/host.js';
import { getV08Prefs, resetV08Prefs } from '../src/settings/prefs-adapter.js';
import { IdeShell } from '../src/workbench/IdeShell.js';
import { useIdeLayout } from '../src/workbench/use-ide-layout.js';

function inApp(node: ReactNode) {
  return <LocaleProvider locale="en"><ContextMenuProvider>{node}</ContextMenuProvider></LocaleProvider>;
}

const config = { workspace_root: '/Users/owner/Workspace', theme: 'warm', accent: 'ember' } as unknown as SystemConfig;

const host: SettingsHost = {
  renderAgents: () => <div data-testid="agents-page">agents</div>,
  renderAutomations: () => <div data-testid="automations-page">automations</div>,
  renderConnectors: () => <div data-testid="connectors-page">MCP servers</div>,
};

function Settings({ initial = { section: 'general' } as SettingsLocation, extraHost }: {
  initial?: SettingsLocation;
  extraHost?: Partial<SettingsHost>;
}) {
  const [location, setLocation] = useState<SettingsLocation>(initial);
  return (
    <>
      <SettingsNav active={location.section} onSelect={section => setLocation({ section })} />
      <SettingsView
        location={location}
        config={config}
        patch={vi.fn()}
        onNavigate={setLocation}
        host={{ ...host, ...extraHost }}
      />
    </>
  );
}

const NAV_ORDER = [
  'Settings',
  'Profile & Account',
  'App', 'General', 'Appearance', 'Notifications', 'Shortcuts',
  'Conversations', 'Chat', 'Translation', 'Company IM',
  'Agents', 'Agents', 'Automations', 'Connectors',
  'Workbench', 'Files & Git', 'Browser', 'Terminal', 'Open With',
  'Data', 'Archive', 'Updates & About',
];

/** The sidebar read top to bottom: title, profile row, group labels and items. */
function navOutline(nav: HTMLElement): string[] {
  return [...nav.querySelectorAll('.set-nav-title, [data-testid="settings8-nav-profile"], .set-nav-label, .set-nav-item')]
    .map(node => (node.getAttribute('data-testid') === 'settings8-nav-profile' ? 'Profile & Account' : node.textContent ?? ''));
}

afterEach(() => { resetV08Prefs(); });

describe('Settings full view (v0.8.2 flat sidebar)', () => {
  it('says "Local · this Mac" on the profile row of the desktop app', () => {
    (window as { gianDesktop?: unknown }).gianDesktop = {};
    try {
      render(inApp(<Settings />));
      expect(screen.getByTestId('settings8-nav-profile')).toHaveTextContent('Local · this Mac');
    } finally {
      delete (window as { gianDesktop?: unknown }).gianDesktop;
    }
  });

  it('lists the profile row and five groups with 16 items, navigation only, and titles the main area', async () => {
    const user = userEvent.setup();
    render(inApp(<Settings />));
    const nav = screen.getByTestId('settings8-nav');
    expect(navOutline(nav)).toEqual(NAV_ORDER);
    expect(within(nav).getAllByRole('group').map(group => group.getAttribute('aria-labelledby'))).toHaveLength(5);
    // jsdom is a browser session: the row says who is signed in.
    expect(screen.getByTestId('settings8-nav-profile')).toHaveTextContent('Signed in');
    expect(screen.getByTestId('settings8-nav-general')).toHaveAttribute('aria-current', 'page');
    expect(screen.getByTestId('settings-page')).toHaveAttribute('data-section', 'general');
    expect(screen.getByRole('heading', { level: 1, name: 'General' })).toBeInTheDocument();
    await user.click(screen.getByTestId('settings8-nav-chat'));
    expect(screen.getByRole('heading', { level: 1, name: 'Chat' })).toBeInTheDocument();
    // Chat shows the Chat section only; Translation is its own item. v0.8.2
    // WS-3b: both are registry pages now, not hosted 0.7.7 sections.
    expect(screen.getByTestId('settings8-chat')).toHaveAttribute('data-sections', 'chat');
    expect(screen.queryByTestId('legacy-chat')).toBeNull();
    await user.click(screen.getByTestId('settings8-nav-translation'));
    expect(screen.getByTestId('settings8-translation')).toHaveAttribute('data-sections', 'translation');
    await user.click(screen.getByTestId('settings8-nav-agents'));
    expect(screen.getByTestId('agents-page')).toBeInTheDocument();
    await user.click(screen.getByTestId('settings8-nav-profile'));
    expect(screen.getByTestId('settings8-nav-profile')).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('heading', { level: 1, name: 'Profile & Account' })).toBeInTheDocument();
  });

  it('draws one Form header (title + description) and puts page actions on its title row', async () => {
    const user = userEvent.setup();
    function WithAction() {
      return (
        <>
          <SettingsHeaderActions><button type="button" data-testid="page-action">Run</button></SettingsHeaderActions>
          <p>body</p>
        </>
      );
    }
    registerSettingsPage('browser', WithAction);
    render(inApp(<Settings />));
    expect(screen.getByTestId('settings-page')).toHaveAttribute('data-header', 'form');
    expect(screen.getByText('Where Gian starts and which folders it offers first.')).toBeInTheDocument();
    await user.click(screen.getByTestId('settings8-nav-browser'));
    const header = screen.getByRole('heading', { level: 1, name: 'Browser' }).closest('header')!;
    expect(within(header).getByTestId('page-action')).toBeInTheDocument();
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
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

  it('has no More card, no breadcrumb and no second-level page: every page is one sidebar click', async () => {
    const user = userEvent.setup();
    render(inApp(<Settings />));
    expect(screen.queryByText('More')).toBeNull();
    expect(document.querySelector('[data-testid^="settings8-more-"]')).toBeNull();
    // Language is hidden while English is the only locale (Q5).
    expect(screen.queryByRole('combobox', { name: 'Language' })).toBeNull();
    for (const key of ['shortcuts', 'notifications', 'updates', 'archive', 'files', 'browser', 'terminal', 'openwith'] as const) {
      await user.click(screen.getByTestId(`settings8-nav-${key}`));
      expect(screen.getByTestId('settings-page')).toHaveAttribute('data-section', key);
      expect(screen.queryByTestId('settings8-crumb')).toBeNull();
      expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    }
  });

  it('shows Automations, Connectors and registered pages without exposing Slack Bridge', async () => {
    const user = userEvent.setup();
    render(inApp(<Settings />));
    await user.click(screen.getByTestId('settings8-nav-automations'));
    expect(screen.getByTestId('automations-page')).toBeInTheDocument();
    // v0.8.2 WS-3c: the shell draws the title row (no `ownHeader` any more).
    expect(screen.getByRole('heading', { level: 1, name: 'Automations' })).toBeInTheDocument();
    expect(screen.getByTestId('settings-page')).toHaveAttribute('data-header', 'list-detail');
    await user.click(screen.getByTestId('settings8-nav-connectors'));
    expect(screen.getByTestId('connectors-page')).toHaveTextContent('MCP servers');
    expect(screen.queryByTestId('settings8-nav-slack-bridge')).toBeNull();
    expect(screen.getByTestId('connectors-page')).not.toHaveTextContent('Slack Bridge');
    registerSettingsPage('company-im', () => <div data-testid="lane1-company-im">enroll</div>);
    await user.click(screen.getByTestId('settings8-nav-company-im'));
    expect(screen.getByTestId('lane1-company-im')).toBeInTheDocument();
  });

  it('Profile: display name and the compact Upload | Letter picker with 8 colours', async () => {
    const user = userEvent.setup();
    render(inApp(<Settings initial={{ section: 'profile' }} />));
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
  // v0.8.2 WS-6a (settings-ux.md §3): the theme row is the Light / Dark /
  // System mode plus the skin on screen, which opens Settings › Appearance;
  // the accent dots went (no accent picker with integrated skins), so the
  // Theme/Accent assertions became mode and skin-row assertions.
  it('changes the mode through settings.save, opens Appearance from the skin row, omits Agent usage, and jumps to Profile on Edit', async () => {
    const user = userEvent.setup();
    const onPatch = vi.fn();
    const onOpenSettings = vi.fn();
    const onOpenProfile = vi.fn();
    const onOpenAppearance = vi.fn();
    const { unmount } = render(inApp(
      <AvatarQuickPopover
        onOpenSettings={onOpenSettings}
        onOpenProfile={onOpenProfile}
        onOpenAppearance={onOpenAppearance}
        appearance={{ config: { appearance_mode: 'light', skin_light: 'harbor', skin_dark: 'nocturne' }, onPatch }}
      />,
    ));
    await user.click(screen.getByTestId('topbar-avatar'));
    expect(screen.getByTestId('avatar-mode-light')).toHaveAttribute('aria-checked', 'true');
    await user.click(screen.getByTestId('avatar-mode-dark'));
    expect(onPatch).toHaveBeenLastCalledWith({ appearance_mode: 'dark' });
    await user.click(screen.getByTestId('avatar-mode-system'));
    expect(onPatch).toHaveBeenLastCalledWith({ appearance_mode: 'system' });
    expect(screen.queryByTestId('avatar-accent-teal')).toBeNull();
    expect(screen.getByTestId('avatar-skin')).toHaveTextContent('Harbor');
    await user.click(screen.getByTestId('avatar-skin'));
    expect(onOpenAppearance).toHaveBeenCalledTimes(1);
    expect(onOpenSettings).not.toHaveBeenCalled();
    unmount();
    render(inApp(
      <AvatarQuickPopover
        onOpenSettings={onOpenSettings}
        onOpenProfile={onOpenProfile}
        appearance={{ config: { appearance_mode: 'light', skin_light: 'harbor', skin_dark: 'nocturne' }, onPatch }}
      />,
    ));
    await user.click(screen.getByTestId('topbar-avatar'));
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
      const [location, setLocation] = useState<SettingsLocation>({ section: 'chat' });
      const navigateSettings = (next: SettingsLocation) => {
        setLocation(next);
        setSettingsOpen(true);
      };
      return (
        <>
          <AvatarQuickPopover
            onOpenSettings={() => setSettingsOpen(true)}
            onOpenProfile={() => navigateSettings({ section: 'profile' })}
          />
          {settingsOpen && (
            <>
              <SettingsNav active={location.section} onSelect={section => navigateSettings({ section })} />
              <SettingsView
                location={location}
                config={config}
                patch={vi.fn()}
                onNavigate={navigateSettings}
                host={host}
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
