// v0.8.5, #191: Gian installs the driver of Computer Use itself, where the Host
// says it can: one button, how far it is, try again, and remove. The stand-in
// answers as `handleComputerUse` of the Go Host does. Nothing is installed.
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConnectorsPage } from '../src/connectors8/ConnectorsPage.js';
import { Toaster } from '../src/components/Toaster.js';
import { __resetFeedback } from '../src/feedback.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { MenuProvider } from '../src/ui/index.js';
import { connectorsFetch, ConnectorsHost } from './fixtures/connectors-host.js';
import { mockFetch } from './setup.js';

beforeEach(() => { localStorage.clear(); __resetFeedback(); vi.useFakeTimers({ shouldAdvanceTime: true }); });
afterEach(() => { vi.useRealTimers(); });

async function open(prepare: (host: ConnectorsHost) => void) {
  const host = new ConnectorsHost();
  prepare(host);
  mockFetch(connectorsFetch(host) as typeof fetch);
  render(<LocaleProvider locale="en"><MenuProvider><ConnectorsPage bots={[]} sessions={[]} /><Toaster /></MenuProvider></LocaleProvider>);
  const user = userEvent.setup({ advanceTimers: ms => vi.advanceTimersByTime(ms) });
  const row = screen.getByTestId('conn8-row-computer-use');
  await user.click(row);
  const card = await screen.findByTestId('computer-use-card');
  const asked = (method: string) => host.requests.filter(request => request.method === method && request.path === '/api/computer-use/install').length;
  const looks = () => host.requests.filter(request => request.method === 'GET' && request.path === '/api/connectors/computer-use').length;
  return { host, user, row, card, asked, looks };
}
const later = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

describe('the driver of Computer Use, where Gian can install it', () => {
  it('one button installs it and says how far it is until it is there', async () => {
    const { user, row, card, asked, looks } = await open(host => host.noDriver({}, []));
    const button = await screen.findByTestId('computer-use-install');
    expect(button).toHaveTextContent('Install');
    expect(within(card).getByText(/Gian gets it from its/)).toBeVisible();
    expect(within(card).getByRole('link', { name: 'official releases' })).toHaveAttribute('href', 'https://github.com/trycua/cua/releases');
    expect(within(card).queryByText(/in Applications/)).toBeNull();
    await user.click(button);
    expect(asked('POST')).toBe(1);
    const at = await screen.findByTestId('computer-use-installing');
    expect(at).toHaveTextContent('Downloading');
    expect(within(at).getByRole('progressbar')).not.toHaveAttribute('aria-valuenow');
    expect(screen.queryByTestId('computer-use-install')).toBeNull();
    await waitFor(() => expect(row).toHaveAccessibleDescription(/^Installing/));
    const before = looks();
    await later(3000);
    expect(looks()).toBe(before + 3);
  });

  it('follows it through each step, then shows the driver and stops asking', async () => {
    const at = { target_version: '0.9.2', total_bytes: 48_200_000 };
    const { row, looks } = await open(host => host.noDriver({ state: 'downloading' }, [
      { ...at, bytes_downloaded: 20_300_000, progress_percent: 42 }, { bytes_downloaded: 48_200_000, progress_percent: 100, state: 'verifying' }, { state: 'installing' }, { state: 'installed' },
    ]));
    const line = await screen.findByTestId('computer-use-installing');
    expect(line).toHaveTextContent('Cua Driver 0.9.2');
    expect(line).toHaveTextContent('Downloading 20.3 of 48.2 MB');
    expect(within(line).getByRole('progressbar', { name: 'Downloading' })).toHaveAttribute('aria-valuenow', '42');
    await later(1000);
    expect(line).toHaveTextContent('Checking the download');
    expect(within(line).getByRole('progressbar')).not.toHaveAttribute('aria-valuenow');
    await later(1000);
    expect(line).toHaveTextContent('Installing');
    expect(screen.getByTestId('computer-use-toggle')).toBeDisabled();
    await later(1000);
    expect(screen.queryByTestId('computer-use-installing')).toBeNull();
    expect(screen.getByTestId('computer-use-remove')).toBeEnabled();
    expect(screen.getByTestId('computer-use-toggle')).toBeEnabled();
    expect(screen.getByTestId('computer-use-request-permissions')).toBeVisible();
    expect(row).toHaveAccessibleDescription(/^Disabled/);
    const done = looks();
    await later(5000);
    expect(looks()).toBe(done);
  });

  it.each([
    'Cua Driver SHA-256 mismatch.', 'Cua Driver SHA256SUMS mismatch.', 'Invalid SHA256SUMS digest or size.', 'Truncated Cua Driver archive.',
    'Invalid Cua Driver code signature.', 'Unsafe Cua Driver archive entry.',
  ])('says in plain words that a download is not what it should be: %s', async error => {
    await open(host => host.noDriver({ state: 'error', error }));
    expect((await screen.findByTestId('computer-use-install-error')).textContent).toBe('The download was damaged or changed, so nothing was installed.');
  });

  it.each([
    'Invalid or oversized Cua Driver download (HTTP 503).', 'No Cua Driver SHA-256 available.', 'No compatible Cua Driver release found.', 'Cua Driver failed during installing.',
  ])('keeps the words of the Host for the rest: %s', async error => {
    await open(host => host.noDriver({ state: 'error', error }));
    expect((await screen.findByTestId('computer-use-install-error')).textContent).toBe(`Cua Driver was not installed. ${error}`);
  });

  it('names no tools of a driver that is not there, but says what bots could use', async () => {
    await open(host => host.noDriver());
    await screen.findByTestId('computer-use-install');
    expect(screen.queryByText(/^Tools/)).toBeNull();
    expect(screen.getByRole('heading', { name: 'What bots can use' })).toBeVisible();
    expect(screen.getByText(/screenshots, mouse and keyboard, the clipboard/)).toBeVisible();
  });

  it('says why it did not work, and tries again', async () => {
    const { user, asked } = await open(host => host.noDriver({ state: 'error', error: 'No compatible Cua Driver release found.' }));
    expect(await screen.findByTestId('computer-use-install-error')).toHaveTextContent('Cua Driver was not installed. No compatible Cua Driver release found.');
    const again = screen.getByTestId('computer-use-install');
    expect(again).toHaveTextContent('Try again');
    await user.click(again);
    expect(asked('POST')).toBe(1);
    expect(await screen.findByTestId('computer-use-installing')).toBeVisible();
    expect(screen.queryByTestId('computer-use-install-error')).toBeNull();
  });

  it('removes what it installed, once you say so', async () => {
    const { user, asked } = await open(host => { host.installer = { managed: true, install: { state: 'installed', target_version: '1.4.0', error: null }, next: [] }; host.computerUse!.enabled = true; });
    await user.click(await screen.findByTestId('computer-use-remove'));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('Remove Cua Driver?');
    expect(dialog).toHaveTextContent('This turns Computer Use off.');
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(asked('DELETE')).toBe(0);
    await user.click(screen.getByTestId('computer-use-remove'));
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(asked('DELETE')).toBe(1));
    expect(await screen.findByTestId('computer-use-install')).toHaveTextContent('Install');
    expect(screen.getByTestId('computer-use-toggle')).toHaveAttribute('aria-checked', 'false');
  });

  it('says it when the Host refuses, in its words', async () => {
    const { host, user } = await open(shown => { shown.installer = { managed: true, install: { state: 'installed', error: null }, next: [] }; });
    const button = await screen.findByTestId('computer-use-remove');
    host.installer!.managed = false;
    await user.click(button);
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Remove' }));
    expect(await screen.findByText('No removable managed Cua Driver installation')).toBeVisible();
  });

  it('leaves a driver alone that you installed yourself', async () => {
    await open(host => { host.installer = { managed: false, install: { state: 'idle', error: null }, next: [] }; });
    expect(await screen.findByText('/Applications/CuaDriver.app')).toBeVisible();
    expect(screen.queryByTestId('computer-use-remove')).toBeNull();
    expect(screen.queryByTestId('computer-use-install')).toBeNull();
  });
});

describe('where Gian cannot install it', () => {
  it('an older Host: where to get the driver, as before, and no button', async () => {
    const { card } = await open(host => { host.noDriver(); host.installer = null; });
    expect(await within(card).findByText(/in Applications/)).toBeVisible();
    expect(within(card).getByRole('link', { name: 'official releases' })).toBeVisible();
    expect(screen.queryByTestId('computer-use-install')).toBeNull();
  });
});
