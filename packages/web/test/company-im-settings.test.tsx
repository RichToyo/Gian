import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { CompanyImProvider, createMockCompanyImApi, type MockCompanyImOptions } from '../src/company-im/index.js';
import { CompanyImSettingsPage } from '../src/company-im/settings/CompanyImSettingsPage.js';
import { CompanyImIdentityLine, CompanyImPublishNote } from '../src/company-im/settings/CompanyImLines.js';
import { proposedHandle } from '../src/company-im/settings/copy.js';

function mount(options: MockCompanyImOptions, ui = <CompanyImSettingsPage defaultDeviceLabel="Studio MacBook Pro" />) {
  const api = createMockCompanyImApi(options);
  render(<CompanyImProvider api={api}>{ui}</CompanyImProvider>);
  return api;
}
const page = () => screen.getByTestId('coim-page');

describe('Settings › Company IM', () => {
  it('shows Set up… disabled with "Not available in this build" when the Host has it off (R6-D1)', async () => {
    mount({ scenario: 'disabled' });
    await waitFor(() => expect(page().dataset.state).toBe('disabled'));
    expect(screen.getByTestId('coim-setup')).toBeDisabled();
    expect(screen.getByText('Not available in this build.')).toBeInTheDocument();
    expect(screen.getByTestId('coim-visibility')).toBeInTheDocument();
  });

  it('checks the address as you type and keeps Agree and enroll above Who can see what (R6-D2, R6-D4)', async () => {
    mount({ scenario: 'unenrolled' });
    fireEvent.click(await screen.findByTestId('coim-setup'));
    const enroll = screen.getByTestId('coim-enroll');
    expect(enroll).toHaveTextContent('Agree and enroll');
    expect(enroll.compareDocumentPosition(screen.getByTestId('coim-visibility')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByRole('checkbox')).toBeNull();
    fireEvent.change(screen.getByTestId('coim-code'), { target: { value: 'K7Q2' } });
    fireEvent.change(screen.getByTestId('coim-address'), { target: { value: 'http://im.acme.example' } });
    expect(screen.getByTestId('coim-address-error')).toHaveTextContent('Use https://');
    expect(enroll).toBeDisabled();
    fireEvent.change(screen.getByTestId('coim-address'), { target: { value: 'https://im.acme.example/rooms' } });
    expect(screen.getByTestId('coim-address-error')).toHaveTextContent('Enter the server address only.');
    fireEvent.change(screen.getByTestId('coim-address'), { target: { value: 'http://localhost:8787' } });
    expect(screen.queryByTestId('coim-address-error')).toBeNull();
    expect(enroll).toBeEnabled();
  });

  it('recovers from an expired code: code cleared and focused, address and label kept', async () => {
    mount({ scenario: 'unenrolled' });
    fireEvent.click(await screen.findByTestId('coim-setup'));
    fireEvent.change(screen.getByTestId('coim-address'), { target: { value: 'https://im.acme.example' } });
    fireEvent.change(screen.getByTestId('coim-code'), { target: { value: 'EXPIRED-1' } });
    fireEvent.click(screen.getByTestId('coim-enroll'));
    expect(await screen.findByTestId('coim-code-error')).toHaveTextContent('expired');
    expect(screen.getByTestId('coim-code')).toHaveValue('');
    expect(screen.getByTestId('coim-code')).toHaveFocus();
    expect(screen.getByTestId('coim-address')).toHaveValue('https://im.acme.example');
    expect(screen.getByTestId('coim-label')).toHaveValue('Studio MacBook Pro');
  });

  it('locks the form while enrolling, then lands on Enrolled', async () => {
    mount({ scenario: 'unenrolled', enrollMs: 30 });
    fireEvent.click(await screen.findByTestId('coim-setup'));
    fireEvent.change(screen.getByTestId('coim-address'), { target: { value: 'https://im.acme.example' } });
    fireEvent.change(screen.getByTestId('coim-code'), { target: { value: 'K7Q2' } });
    fireEvent.click(screen.getByTestId('coim-enroll'));
    await waitFor(() => expect(page().dataset.state).toBe('enrolling'));
    expect(screen.getByTestId('coim-address')).toHaveAttribute('readonly');
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    await waitFor(() => expect(page().dataset.state).toBe('enrolled'));
    expect(screen.getByTestId('coim-me')).toHaveTextContent('Alex Kim@alex');
  });

  it('shows one unreachable message for IM_UNAVAILABLE (R6-D3)', async () => {
    mount({ scenario: 'unenrolled' });
    fireEvent.click(await screen.findByTestId('coim-setup'));
    fireEvent.change(screen.getByTestId('coim-address'), { target: { value: 'https://unreachable.acme.example' } });
    fireEvent.change(screen.getByTestId('coim-code'), { target: { value: 'K7Q2' } });
    fireEvent.click(screen.getByTestId('coim-enroll'));
    expect(await screen.findByTestId('coim-banner')).toHaveTextContent('Couldn’t reach unreachable.acme.example, or setup didn’t finish.');
  });

  it('shows Access ended for auth_failed with Try again and Remove from this Mac (R6-D9)', async () => {
    mount({ scenario: 'auth_failed' });
    await waitFor(() => expect(page().dataset.state).toBe('revoked'));
    expect(screen.getByTestId('coim-connection')).toHaveTextContent('Access ended');
    expect(screen.getByTestId('coim-retry')).toBeInTheDocument();
    expect(screen.getByTestId('coim-remove-revoked')).toBeInTheDocument();
    expect(screen.queryByTestId('coim-publish')).toBeNull();
  });

  it('publishes only the bots you select, with no Unpublish anywhere (R6-D7)', async () => {
    const api = mount({ bots: { inbox: 'active', review: 'unpublished', ops: 'unpublished' } });
    const publish = vi.spyOn(api, 'publishBots');
    fireEvent.click(await screen.findByTestId('coim-publish'));
    const dialog = screen.getByTestId('coim-publish-dialog');
    expect(within(dialog).getByTestId('coim-publish-confirm')).toBeDisabled();
    fireEvent.click(within(dialog).getByTestId('coim-pick-ops'));
    fireEvent.click(within(dialog).getByTestId('coim-publish-confirm'));
    await waitFor(() => expect(screen.queryByTestId('coim-publish-dialog')).toBeNull());
    expect(publish).toHaveBeenCalledWith(['ops']);
    expect(screen.queryByText(/unpublish/i)).toBeNull();
  });

  it('lists needs-reconcile and Removal failed rows with Reconcile / Retry (R6-D8)', async () => {
    const api = mount({ bots: { inbox: 'ambiguous', gone: 'pending_offboard' } });
    const reconcile = vi.spyOn(api, 'reconcileBots');
    const failed = await screen.findByTestId('coim-removal-failed');
    expect(failed).toHaveTextContent('Deleted botRemoval failed');
    expect(screen.getByTestId('coim-needs-reconcile')).toHaveTextContent('Needs reconcile');
    fireEvent.click(within(failed).getByRole('button', { name: /Retry/ }));
    await waitFor(() => expect(reconcile).toHaveBeenCalledWith(['gone']));
    await waitFor(() => expect(screen.queryByTestId('coim-removal-failed')).toBeNull());
  });

  it('disconnects, reconnects, and removes this Mac only after the confirmation', async () => {
    const api = mount({});
    const unenroll = vi.spyOn(api, 'unenroll');
    fireEvent.click(await screen.findByTestId('coim-disconnect'));
    await waitFor(() => expect(screen.getByTestId('coim-connection')).toHaveTextContent('Disconnected'));
    fireEvent.click(screen.getByTestId('coim-reconnect'));
    await waitFor(() => expect(screen.getByTestId('coim-connection')).toHaveTextContent('Connected'));
    fireEvent.click(screen.getByTestId('coim-disconnect'));
    await waitFor(() => expect(screen.getByTestId('coim-connection')).toHaveTextContent('Disconnected'));
    fireEvent.click(screen.getByTestId('coim-remove'));
    expect(unenroll).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('coim-remove-confirm'));
    await waitFor(() => expect(page().dataset.state).toBe('unenrolled'));
    expect(unenroll).toHaveBeenCalledTimes(1);
  });

  it('keeps private bot DM sync opt-in, toggles it, and runs backfill with inline feedback', async () => {
    const api = mount({
      bots: { inbox: 'active', review: 'unpublished' },
      botDetails: { inbox: { display_name: 'Inbox Bot' } },
    });
    const setDmSync = vi.spyOn(api, 'setBotDmSync');
    const backfill = vi.spyOn(api, 'backfillConversation');

    const toggle = await screen.findByTestId('coim-dmsync-toggle-inbox') as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    expect(screen.queryByTestId('coim-backfill-inbox')).toBeNull();
    expect(screen.queryByTestId('coim-published-bot-review')).toBeNull();

    fireEvent.click(toggle);
    await waitFor(() => expect(setDmSync).toHaveBeenCalledWith('inbox', true));
    const backfillBtn = await screen.findByTestId('coim-backfill-inbox');
    expect(backfillBtn).toBeEnabled();

    fireEvent.click(backfillBtn);
    await waitFor(() => expect(backfill).toHaveBeenCalledWith('d-inbox'));
    expect(await screen.findByTestId('coim-backfill-result-inbox')).toHaveTextContent('Imported 0, existing 0, skipped 0.');

    expect(screen.getByTestId('coim-visibility')).toHaveTextContent('Private bot DMs stay local until enabled.');
  });
});

describe('company IM lines outside Settings', () => {
  it('adds the company identity line to the avatar popover and opens Settings (R6-D5)', async () => {
    const onOpen = vi.fn();
    mount({}, <CompanyImIdentityLine onOpen={onOpen} />);
    const line = await screen.findByTestId('avatar-company-im');
    expect(line).toHaveTextContent('Company IM · @alex on im.acme.example');
    fireEvent.click(line);
    expect(onOpen).toHaveBeenCalled();
  });

  it('renders nothing while not enrolled', async () => {
    mount({ scenario: 'unenrolled' }, <><CompanyImIdentityLine /><CompanyImPublishNote name="Release Notes" /></>);
    await act(async () => { await new Promise(r => setTimeout(r, 10)); });
    expect(screen.queryByTestId('avatar-company-im')).toBeNull();
    expect(screen.queryByTestId('new-bot-company-im-note')).toBeNull();
  });

  it('notes the auto-publish handle in New local bot (R6-D6)', async () => {
    mount({}, <CompanyImPublishNote name="Release Notes" />);
    expect(await screen.findByTestId('new-bot-company-im-note')).toHaveTextContent('Will be published as @release-notes on im.acme.example.');
  });

  it('derives distinct handles when bot names have no ASCII alphanumerics', async () => {
    expect(proposedHandle('---', '173f29f7-5a2c-435b')).toBe('bot-173f29f7');
    expect(proposedHandle('!!!', 'd956165c-61e5-424a')).toBe('bot-d956165c');
    expect(proposedHandle('αβγ', 'a1b2c3d4-1111')).toBe('bot-a1b2c3d4');
    expect(proposedHandle('Bot', '9999aaaa-2222')).toBe('bot-9999aaaa');
    expect(proposedHandle('---')).toBe('bot');

    mount({
      bots: { '173f29f7-5a2c': 'unpublished', 'd956165c-61e5': 'unpublished' },
      botDetails: {
        '173f29f7-5a2c': { handle: 'bot-173f29f7' },
        'd956165c-61e5': { handle: 'bot-d956165c' },
      },
    });
    fireEvent.click(await screen.findByTestId('coim-publish'));
    const dialog = screen.getByTestId('coim-publish-dialog');
    expect(within(dialog).getByTestId('coim-pick-173f29f7-5a2c')).toHaveTextContent('@bot-173f29f7');
    expect(within(dialog).getByTestId('coim-pick-d956165c-61e5')).toHaveTextContent('@bot-d956165c');
  });
});
