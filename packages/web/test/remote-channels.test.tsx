/**
 * A bot's "Allow in other Gians' channels" (explicit opt-in; hidden while
 * the Host doesn't report it). The Host is a fetch stub. (The 0.7.7
 * Settings › Remote cases left with Remote & Devices in 0.8.2.)
 */
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ExternalChannelsToggle } from '../src/botsv8/GearRuntime.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { __resetFeedback } from '../src/feedback.js';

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

beforeEach(() => { __resetFeedback(); });
afterEach(() => { vi.unstubAllGlobals(); });

describe("a bot's opt-in to other Gians' channels", () => {
  // Gear › How it runs (M5.8); Gear shows it only while the Host reports the setting (bot-config.test.tsx).
  const open = (allowExternalChannels: boolean) => render(
    <LocaleProvider>
      <ExternalChannelsToggle botId="inbox" initial={allowExternalChannels} />
    </LocaleProvider>,
  );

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
