import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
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
      displays: [],
    },
  };
}

afterEach(() => {
  delete window.gianDesktop;
  vi.unstubAllGlobals();
});

describe('ComputerUseCard permissions', () => {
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
