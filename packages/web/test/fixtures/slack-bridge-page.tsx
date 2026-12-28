/**
 * Settings › Slack Bridge against the made-up Host of the harness, for its
 * tests: `setup` draws the page, `sent` reads what it asked for, and
 * `expectNowhere` looks for a token in every place one could stay.
 */
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, vi, type MockInstance } from 'vitest';
import { createSlackBridgeFakeHost, type SlackFakeHostOptions } from '../../harness/acceptance/slack-bridge-seed.js';
import { getSnapshot as feedbackSnapshot } from '../../src/feedback.js';
import { LocaleProvider } from '../../src/i18n/index.js';
import { SlackBridgePage } from '../../src/settings/pages/SlackBridgePage.js';
import { MenuProvider } from '../../src/ui/index.js';
import { createOperationHarness } from '../operation-test-utils.js';
import { mockFetch } from '../setup.js';

export type Override = (method: string, path: string, body: unknown) => Response | null;

let consoleSpies: MockInstance[] = [];

/** Before each test and after it: what the app writes to the console. */
export function watchConsole() {
  consoleSpies = (['log', 'info', 'warn', 'error', 'debug'] as const).map(name => vi.spyOn(console, name));
}
export function unwatchConsole() {
  for (const spy of consoleSpies) spy.mockRestore();
}

export function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

export function installHost(options: SlackFakeHostOptions & { override?: Override } = {}) {
  const host = createSlackBridgeFakeHost(options);
  mockFetch(async (input, init) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    const path = new URL(url, 'http://test.invalid').pathname;
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as unknown : null;
    const forced = options.override?.(method, path, body);
    if (forced) {
      host.requests.push({ method, path, body });
      return forced;
    }
    const answer = host.handle(url, init);
    if (!answer) return json({ error: 'not found' }, 404);
    const result = await answer;
    return json(result.body, result.status);
  });
  const sent = (method: string, path: string) => host.requests.filter(request => request.method === method && request.path === path);
  return { host, sent };
}

export function setup(options: SlackFakeHostOptions & { override?: Override } = {}) {
  const { host, sent } = installHost(options);
  const harness = createOperationHarness();
  const storeSpies = (['startRun', 'writeOverlays', 'applyResult', 'markTimedOut'] as const).map(name => vi.spyOn(harness.store, name));
  const Wrapper = harness.wrapper;
  render(
    <Wrapper>
      <LocaleProvider locale="en">
        <MenuProvider>
          <SlackBridgePage item="slack-bridge" config={null} patch={vi.fn()} navigate={vi.fn()} />
        </MenuProvider>
      </LocaleProvider>
    </Wrapper>,
  );
  return { host, sent, storeSpies, user: userEvent.setup() };
}

/** No trace of a secret anywhere the page or the app could keep it. */
export function expectNowhere(secret: string, storeSpies: MockInstance[]) {
  expect(document.body.innerHTML).not.toContain(secret);
  for (const input of document.querySelectorAll('input')) expect(input.value).not.toContain(secret);
  for (const storage of [localStorage, sessionStorage]) {
    for (let index = 0; index < storage.length; index += 1) {
      const key = storage.key(index) ?? '';
      expect(`${key}=${storage.getItem(key)}`).not.toContain(secret);
    }
  }
  for (const spy of consoleSpies) expect(JSON.stringify(spy.mock.calls)).not.toContain(secret);
  for (const spy of storeSpies) expect(JSON.stringify(spy.mock.calls)).not.toContain(secret);
  expect(JSON.stringify(feedbackSnapshot())).not.toContain(secret);
}

/** The page, with one of its parts open. */
export const page = async (part?: 'bots' | 'channels') => {
  const root = await screen.findByTestId('slack-bridge-page');
  if (part) act(() => screen.getByTestId(`sb-part-${part}`).click());
  return root;
};
export const lastToast = () => feedbackSnapshot().toasts.at(-1)?.message;
