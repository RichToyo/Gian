import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ContextMenuProvider } from '../src/components/ContextMenu.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { ConnectorsSettingsPage } from '../src/connectors8/ConnectorsV8.js';
import { ComputerUseCard } from '../src/connectors8/computer-use-card.js';

function connector(screenRecording: string, accessibility: boolean) {
  return {
    enabled: false,
    broker_available: true,
    status: {
      enabled: false,
      emergency_stopped: false,
      platform: 'darwin',
      permissions: { screen_recording: screenRecording, accessibility },
      installed: true, version: '0.73.7', daemon_running: true,
      tools: ['cua_get_window_state', 'cua_check_permissions'],
    },
  };
}

afterEach(() => {
  delete window.gianDesktop;
  vi.unstubAllGlobals();
});

describe('ComputerUseCard permissions', () => {
  it('shares live status across the list and header and separates tool badges', async () => {
    const user = userEvent.setup();
    const data = connector('granted', true);
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      if (url !== '/api/connectors/computer-use') return Response.json({ connectors: [] });
      const enabled = init?.method !== 'PUT';
      return Response.json({ ...data, enabled, broker_available: true, status: { ...data.status, enabled } });
    }));
    render(<LocaleProvider locale="en"><ContextMenuProvider>
      <ConnectorsSettingsPage bots={[]} sessions={[]} links={{ openBinding: vi.fn(), newInbound: vi.fn() }} />
    </ContextMenuProvider></LocaleProvider>);
    const row = screen.getByTestId('conn8-row-computer-use');
    await waitFor(() => expect(row).toHaveTextContent('Enabled'));
    await user.click(row);
    const header = screen.getByTestId('conn8-detail').querySelector('header');
    expect(header).toHaveTextContent('Enabled');
    const tools = screen.getByTestId('computer-use-tools');
    expect(tools).toHaveClass('c8-tools');
    expect(Array.from(tools.querySelectorAll(':scope > code'), el => el.textContent)).toEqual(data.status.tools);
    expect(screen.getByText(/Powered by Cua Driver 0.73.7/)).toBeVisible();
    await user.click(screen.getByTestId('computer-use-toggle'));
    await waitFor(() => expect(row).toHaveTextContent('Disabled'));
    expect(header).toHaveTextContent('Disabled');
  });

  it('keeps enablement off until the driver is installed', async () => {
    const data = connector('unknown', false);
    data.status.installed = false;
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(data)));
    render(<ComputerUseCard />);
    expect(await screen.findByText(/Not installed/)).toBeVisible();
    expect(screen.getByTestId('computer-use-toggle')).toBeDisabled();
    expect(screen.queryByTestId('computer-use-request-permissions')).toBeNull();
  });

  it('requests native permissions, refreshes status, and refreshes on focus', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(connector('denied', false)), { status: 200 }))
      .mockResolvedValue(new Response(JSON.stringify(connector('granted', true)), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const requestPermissions = vi.fn().mockResolvedValue({ supported: true });
    const openPermissionSettings = vi.fn().mockResolvedValue({ supported: true });
    window.gianDesktop = { computerUse: { requestPermissions, openPermissionSettings } };
    const user = userEvent.setup();
    render(<ComputerUseCard />);

    const request = await screen.findByTestId('computer-use-request-permissions');
    await user.click(request);
    await waitFor(() => expect(requestPermissions).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByTestId('computer-use-request-permissions')).toBeNull());
    expect(screen.getByTestId('computer-use-permissions')).toHaveTextContent('Screen Recording: granted');
    expect(screen.getByTestId('computer-use-permissions')).toHaveTextContent('Accessibility: granted');

    window.dispatchEvent(new Event('focus'));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
  });

  it('keeps the System Settings fallback separate from active requests', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      new Response(JSON.stringify(connector('denied', false)), { status: 200 }),
    ));
    const requestPermissions = vi.fn().mockResolvedValue({ supported: true });
    const openPermissionSettings = vi.fn().mockResolvedValue({ supported: true });
    window.gianDesktop = { computerUse: { requestPermissions, openPermissionSettings } };
    const user = userEvent.setup();
    render(<ComputerUseCard />);

    await user.click(await screen.findByTestId('computer-use-open-permission-settings'));
    await waitFor(() => expect(openPermissionSettings).toHaveBeenCalledTimes(1));
    expect(requestPermissions).not.toHaveBeenCalled();
  });
});
