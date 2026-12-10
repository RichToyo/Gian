/**
 * 0.7.7 Remote settings for channels: a paired Host controller's "Allow
 * remote channels" (`allow_channel_controller`, off by default, never on a
 * phone or browser), the opted-in bots of each connected Gian (read-only),
 * and a bot's "Allow in other Gians' channels" (explicit opt-in; hidden
 * while the Host doesn't report it). The Host is a fetch stub.
 */
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SettingsRemotePage } from '../src/components/SettingsRemotePage.js';
import { EditBotInstructionsDialog } from '../src/assistants/AssistantDialogs.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { __resetFeedback } from '../src/feedback.js';
import { __resetRemoteEnvironmentsForTest } from '../src/controllers/use-remote-environments.js';
import { createRemoteSettingsFixture } from '../src/remote-settings/fixture.js';
import type { RemoteDeviceInfo } from '../src/remote-settings/types.js';
import { renderWithOperations } from './operation-test-utils.js';

type Call = { method: string; path: string; body: unknown };

function stubHost(handler: (call: Call) => unknown) {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string, init: RequestInit = {}) => {
    const path = new URL(input, 'http://localhost').pathname;
    const call = { method: init.method ?? 'GET', path, body: typeof init.body === 'string' ? JSON.parse(init.body) : null };
    calls.push(call);
    const result = handler(call);
    return result === undefined ? new Response('{"error":"not found"}', { status: 404 }) : Response.json(result);
  }));
  return calls;
}

const device = (id: string, name: string): RemoteDeviceInfo => ({
  id, name, platform: '', createdAt: Date.UTC(2026, 11, 1), lastSeenAt: null, activeConnections: 0, revokeStatus: 'active',
});

beforeEach(() => { __resetFeedback(); __resetRemoteEnvironmentsForTest(); });
afterEach(() => { vi.unstubAllGlobals(); });

describe('Settings › Remote for channels', () => {
  it('offers "Allow remote channels" on a Host controller only, off by default, and saves it', async () => {
    let allow = false;
    const calls = stubHost(({ method, path, body }) => {
      if (path === '/api/remote/environments') return { environments: [] };
      if (path === '/api/pa/remote-bots') return { items: [] };
      if (path === '/api/remote/settings') {
        return { devices: [
          { id: 'mac', name: 'Studio Mac', revoke_status: 'active', is_host_controller: true, allow_channel_controller: allow },
          { id: 'phone', name: 'iPhone', revoke_status: 'active', is_host_controller: false, allow_channel_controller: false },
        ] };
      }
      if (method === 'POST' && path === '/api/remote/devices/mac/channel-controller') {
        allow = (body as { allow: boolean }).allow;
        return { id: 'mac', allow_channel_controller: allow, revision: 2 };
      }
      return undefined;
    });
    renderWithOperations(<SettingsRemotePage controller={createRemoteSettingsFixture({ enrolled: true, devices: [device('mac', 'Studio Mac'), device('phone', 'iPhone')] })} />);
    const toggle = await screen.findByTestId('remote-device-channels-mac');
    expect(within(toggle).getByRole('checkbox', { name: 'Allow remote channels' })).not.toBeChecked();
    expect(screen.queryByTestId('remote-device-channels-phone')).toBeNull();
    await userEvent.setup().click(within(toggle).getByRole('checkbox'));
    await waitFor(() => expect(within(screen.getByTestId('remote-device-channels-mac')).getByRole('checkbox')).toBeChecked());
    expect(calls.find(call => call.path.endsWith('/channel-controller'))!.body).toEqual({ allow: true });
  });

  it('lists each connected Gian’s bots that opted in to your channels', async () => {
    stubHost(({ path }) => {
      if (path === '/api/remote/environments') {
        return { environments: [{ id: 'env-studio', name: 'Studio', host_id: 'h', server_origin: 'https://remote.example.com', pending: false,
          connected: true, status: 'connected', removed_at: null, last_seen_at: null }] };
      }
      if (path === '/api/remote/settings') return { devices: [] };
      if (path === '/api/pa/remote-bots') {
        const bot = { memberId: null, environmentId: 'env-studio', environmentName: 'Studio', icon: 'bot', color: 'green', connected: true, status: 'idle' };
        return { items: [
          { ...bot, remoteBotId: 'scout', name: 'Scout', allowExternalChannels: true },
          { ...bot, remoteBotId: 'writer', name: 'Writer', allowExternalChannels: true },
          { ...bot, remoteBotId: 'quiet', name: 'Quiet', allowExternalChannels: false },
        ] };
      }
      return undefined;
    });
    renderWithOperations(<SettingsRemotePage controller={createRemoteSettingsFixture({ enrolled: true })} />);
    expect(await screen.findByTestId('remote-environment-bots-env-studio')).toHaveTextContent('Bots that can join your channels: Scout, Writer');
  });
});

describe("a bot's opt-in to other Gians' channels", () => {
  const open = (allowExternalChannels?: boolean) => render(
    <LocaleProvider>
      <EditBotInstructionsDialog bot={{ id: 'inbox', name: 'Inbox', instructions: '', sessionId: null,
        ...(allowExternalChannels === undefined ? {} : { allowExternalChannels }) }} onClose={() => {}} onSaved={() => {}} />
    </LocaleProvider>,
  );

  it('is hidden while the Host does not report it', () => {
    stubHost(() => undefined);
    open();
    expect(screen.queryByTestId('bot-external-channels')).toBeNull();
  });

  it('is off by default and turning it on is an explicit write', async () => {
    const calls = stubHost(({ method, path, body }) => (method === 'PUT' && path === '/api/pa/bots/inbox/external-channels' ? body : undefined));
    open(false);
    const box = within(screen.getByTestId('bot-external-channels')).getByRole('checkbox', { name: "Allow in other Gians' channels" });
    expect(box).not.toBeChecked();
    await userEvent.setup().click(box);
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]!.body).toEqual({ allowExternalChannels: true });
    await waitFor(() => expect(box).toBeChecked());
  });

  it('rolls back when the Host refuses', async () => {
    stubHost(() => undefined);
    open(false);
    const box = within(screen.getByTestId('bot-external-channels')).getByRole('checkbox');
    await userEvent.setup().click(box);
    await screen.findByRole('alert');
    expect(box).not.toBeChecked();
  });
});
