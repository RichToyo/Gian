/**
 * Rev 6 M5 on the Bots side (S01): the header chip, the Gear sheet's Company
 * IM section, "Removal failed" rows in the Bots sidebar, the shared
 * Delete-bot confirmation, and per-row publish failures (R6-S12–S15, R6-X1,
 * R6-D8). Company IM runs on the in-memory mock adapter; the bots client is
 * mocked so nothing reaches the network.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { CompanyImProvider, createMockCompanyImApi, invalidateCompanyIm, type MockCompanyImOptions } from '../src/company-im/index.js';

const deleteBot = vi.fn(async (_id: string) => {});
vi.mock('../src/bots/bots-client.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/bots/bots-client.js')>()),
  deleteBot: (id: string) => deleteBot(id),
}));
vi.mock('../src/bots/bots-store.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/bots/bots-store.js')>()),
  refreshBots: vi.fn(async () => {}),
}));

const { BotCompanyChip, BotDeleteHost, BotRemovalRows, GearCompanyIm, deleteBotWithConfirm } = await import('../src/botsv8/BotCompanyIm.js');
const { CompanyImSettingsPage } = await import('../src/company-im/settings/CompanyImSettingsPage.js');
const { rememberDeletedBot } = await import('../src/company-im/settings/deleted-bots.js');

const DEV = { id: 'dev-bot', name: 'Dev Bot' };

function mount(options: MockCompanyImOptions, ui: ReactNode) {
  const api = createMockCompanyImApi(options);
  render(<CompanyImProvider api={api}>{ui}</CompanyImProvider>);
  return api;
}

afterEach(() => { localStorage.clear(); deleteBot.mockClear(); });

describe('Bot header chip (R6-S12, R6-S13)', () => {
  it('shows @handle beside Local bot when published', async () => {
    mount({ bots: { 'dev-bot': 'active' } }, <BotCompanyChip bot={DEV} />);
    const chip = await screen.findByTestId('bot-co-chip');
    expect(chip).toHaveTextContent('@dev-bot');
    expect(chip.dataset.state).toBe('published');
    expect(screen.queryByTestId('bot-co-reconcile')).toBeNull();
  });

  it('turns amber with Reconcile while the binding is unsettled, and settles through reconcile', async () => {
    const api = mount({ bots: { 'dev-bot': 'ambiguous' } }, <BotCompanyChip bot={DEV} />);
    const reconcile = vi.spyOn(api, 'reconcileBots');
    expect((await screen.findByTestId('bot-co-chip')).dataset.tone).toBe('needs');
    fireEvent.click(screen.getByTestId('bot-co-reconcile'));
    expect(reconcile).toHaveBeenCalledWith(['dev-bot']);
    await waitFor(() => expect(screen.getByTestId('bot-co-chip').dataset.state).toBe('published'));
  });

  it('renders nothing when not enrolled, local only, or when the bot list is unavailable (local-first)', async () => {
    mount({ scenario: 'unenrolled' }, <div data-testid="a"><BotCompanyChip bot={DEV} /></div>);
    mount({ bots: { 'dev-bot': 'unpublished' } }, <div data-testid="b"><BotCompanyChip bot={DEV} /></div>);
    mount({ failures: { bots: 'IM_UNAVAILABLE' } }, <div data-testid="c"><BotCompanyChip bot={DEV} /></div>);
    await act(async () => { await new Promise(r => setTimeout(r, 20)); });
    for (const id of ['a', 'b', 'c']) expect(screen.getByTestId(id)).toBeEmptyDOMElement();
  });
});

describe('Gear › Company IM (R6-S12, R6-S13, R6-X1)', () => {
  it('Published: handle, host and what colleagues can do; no Unpublish (R6-D7)', async () => {
    mount({ bots: { 'dev-bot': 'active' } }, <GearCompanyIm bot={DEV} />);
    const section = await screen.findByTestId('gear-company-im');
    expect(section).toHaveTextContent('@dev-bot');
    expect(section).toHaveTextContent('on im.acme.example');
    expect(screen.getByTestId('gear-co-pill')).toHaveTextContent('Published');
    expect(within(section).queryByRole('button')).toBeNull();
  });

  it('Needs reconcile: held out of company routing, Reconcile never publishes twice', async () => {
    const api = mount({ bots: { 'dev-bot': 'unsynced' } }, <GearCompanyIm bot={DEV} />);
    const publish = vi.spyOn(api, 'publishBots');
    expect(await screen.findByTestId('gear-co-text')).toHaveTextContent('takes no company messages');
    fireEvent.click(screen.getByTestId('gear-co-reconcile'));
    await waitFor(() => expect(screen.getByTestId('gear-co-pill')).toHaveTextContent('Published'));
    expect(publish).not.toHaveBeenCalled();
  });

  it('a taken handle is a definitive failure: stays local with Retry, not Needs reconcile', async () => {
    mount({
      bots: { 'dev-bot': 'unpublished' },
      botDetails: { 'dev-bot': { failure: { code: 'HANDLE_ALREADY_TAKEN', handle: 'dev-bot' } } },
    }, <GearCompanyIm bot={DEV} />);
    expect(await screen.findByTestId('gear-co-pill')).toHaveTextContent('Couldn’t publish · stays local');
    expect(screen.getByTestId('gear-co-text')).toHaveTextContent('@dev-bot is already taken on im.acme.example');
    expect(screen.queryByTestId('gear-co-reconcile')).toBeNull();
    fireEvent.click(screen.getByTestId('gear-co-retry'));
    await waitFor(() => expect(screen.getByTestId('gear-co-pill')).toHaveTextContent('Published'));
  });

  it('Local only: Publish… opens the explicit-selection dialog with this bot chosen', async () => {
    mount({ bots: { 'dev-bot': 'unpublished' } }, <GearCompanyIm bot={DEV} />);
    fireEvent.click(await screen.findByTestId('gear-co-publish'));
    const dialog = screen.getByTestId('coim-publish-dialog');
    expect(within(dialog).getByTestId('coim-pick-dev-bot')).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(screen.getByTestId('coim-publish-confirm'));
    await waitFor(() => expect(screen.getByTestId('gear-co-pill')).toHaveTextContent('Published'));
    expect(screen.queryByTestId('coim-publish-dialog')).toBeNull();
  });

  it('Access ended: no actions, one message (R6-D9)', async () => {
    mount({ scenario: 'auth_failed', bots: { 'dev-bot': 'active' } }, <GearCompanyIm bot={DEV} />);
    const section = await screen.findByTestId('gear-company-im');
    expect(section.dataset.state).toBe('revoked');
    expect(section).toHaveTextContent('Access ended');
    expect(within(section).queryByRole('button')).toBeNull();
  });
});

describe('Removal failed rows in Bots (R6-S15, R6-D8)', () => {
  it('lists a deleted bot pending removal with its remembered name and Retry', async () => {
    rememberDeletedBot('old-review', 'Review');
    const api = mount({ bots: { 'dev-bot': 'active', 'old-review': 'pending_offboard' } }, <BotRemovalRows localIds={['dev-bot']} />);
    const reconcile = vi.spyOn(api, 'reconcileBots');
    const row = await screen.findByTestId('bots8-removal:old-review');
    expect(row).toHaveTextContent('Review');
    expect(row).toHaveTextContent('Removal failed');
    expect(row).toHaveTextContent('Deleted · stopped replying');
    fireEvent.click(screen.getByTestId('bots8-removal:old-review:retry'));
    expect(reconcile).toHaveBeenCalledWith(['old-review']);
    await waitFor(() => expect(screen.queryByTestId('bots8-removal:old-review')).toBeNull());
    // The server confirmed the removal, so the name note is dropped.
    await waitFor(() => expect(localStorage.getItem('gian.v08.deletedBotNames')).toBe('{}'));
  });

  it('falls back to the adapter’s name, then "Deleted bot"; a bot still on this Mac gets no row', async () => {
    mount({
      bots: { a: 'pending_offboard', b: 'pending_offboard', 'dev-bot': 'pending_offboard' },
      botDetails: { a: { display_name: 'Scribe' } },
    }, <BotRemovalRows localIds={['dev-bot']} />);
    expect(await screen.findByTestId('bots8-removal:a')).toHaveTextContent('Scribe');
    expect(screen.getByTestId('bots8-removal:b')).toHaveTextContent('Deleted bot');
    expect(screen.queryByTestId('bots8-removal:dev-bot')).toBeNull();
  });

  it('Settings › Company IM lists the same row by name, plus a refused publish with Retry', async () => {
    rememberDeletedBot('old-review', 'Review');
    mount({
      bots: { 'dev-bot': 'active', 'old-review': 'pending_offboard', scribe: 'unpublished' },
      botDetails: { scribe: { failure: { code: 'PUBLISH_FAILED' } } },
    }, <CompanyImSettingsPage />);
    expect(await screen.findByTestId('coim-removal-failed')).toHaveTextContent('Review');
    const refused = screen.getByTestId('coim-publish-failed');
    expect(refused).toHaveTextContent('Couldn’t publish · stays local');
    expect(refused).toHaveTextContent('refused to publish this bot');
    expect(screen.queryByTestId('coim-needs-reconcile')).toBeNull();
    fireEvent.click(within(refused).getByRole('button', { name: /Retry/ }));
    await waitFor(() => expect(screen.queryByTestId('coim-publish-failed')).toBeNull());
  });
});

describe('Publish dialog per-row conflicts (R6-X1)', () => {
  it('keeps a taken handle on its row while the others publish', async () => {
    mount({
      bots: { 'dev-bot': 'active', review: 'unpublished', 'scribe-local': 'unpublished' },
      publishFailures: { review: { code: 'HANDLE_ALREADY_TAKEN', handle: 'review' } },
    }, <CompanyImSettingsPage />);
    fireEvent.click(await screen.findByTestId('coim-publish'));
    fireEvent.click(screen.getByTestId('coim-pick-review'));
    fireEvent.click(screen.getByTestId('coim-pick-scribe-local'));
    fireEvent.click(screen.getByTestId('coim-publish-confirm'));
    expect(await screen.findByTestId('coim-pick-error-review')).toHaveTextContent('@review is already taken on im.acme.example');
    await waitFor(() => expect(screen.queryByTestId('coim-pick-scribe-local')).toBeNull());
    expect(screen.getByTestId('coim-pick-review')).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByTestId('coim-publish-confirm')).toHaveTextContent('Retry');
    fireEvent.click(screen.getByTestId('coim-publish-confirm'));
    await waitFor(() => expect(screen.queryByTestId('coim-publish-dialog')).toBeNull());
  });
});

describe('Delete bot, one confirmation for every entry point (R6-S14)', () => {
  it('spells out the immediate stop, server removal and retry for a published bot', async () => {
    mount({ bots: { 'dev-bot': 'active' } }, <BotDeleteHost />);
    let done!: Promise<boolean>;
    act(() => { done = deleteBotWithConfirm(DEV); });
    const dialog = await screen.findByTestId('bot-delete-dialog');
    await waitFor(() => expect(dialog.dataset.published).toBe('true'));
    expect(dialog).toHaveTextContent('Dev Bot stops right away.');
    expect(dialog).toHaveTextContent('Then Gian removes @dev-bot from im.acme.example');
    expect(dialog).toHaveTextContent('Gian keeps the removal and retries it; Bots shows it until it’s done.');
    fireEvent.click(screen.getByTestId('bot-delete-confirm'));
    await expect(done).resolves.toBe(true);
    expect(deleteBot).toHaveBeenCalledWith('dev-bot');
    expect(JSON.parse(localStorage.getItem('gian.v08.deletedBotNames') ?? '{}')).toEqual({ 'dev-bot': 'Dev Bot' });
  });

  it('keeps today’s message for a local-only bot or with company IM off, and Cancel deletes nothing', async () => {
    mount({ scenario: 'unenrolled' }, <BotDeleteHost />);
    let done!: Promise<boolean>;
    act(() => { done = deleteBotWithConfirm(DEV); });
    const dialog = await screen.findByTestId('bot-delete-dialog');
    expect(dialog.dataset.published).toBe('false');
    expect(screen.getByTestId('bot-delete-message')).toHaveTextContent('The bot stops for good.');
    fireEvent.click(screen.getByTestId('bot-delete-cancel'));
    await expect(done).resolves.toBe(false);
    expect(deleteBot).not.toHaveBeenCalled();
    expect(screen.queryByTestId('bot-delete-dialog')).toBeNull();
    act(() => invalidateCompanyIm());
  });
});
