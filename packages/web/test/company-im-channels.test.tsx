import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { CompanyImProvider, createMockCompanyImApi, type MockCompanyImOptions } from '../src/company-im/index.js';
import { CompanyImView, type CompanyImViewProps } from '../src/company-im/view/CompanyImView.js';
import { DeliveryLine, sendBlock } from '../src/company-im/view/ConversationPane.js';
import { FIXTURE_MEMBERS } from '../src/company-im/fixtures.js';

function mount(options: MockCompanyImOptions = {}, props: Partial<CompanyImViewProps> = {}) {
  const api = createMockCompanyImApi(options);
  render(<CompanyImProvider api={api}><CompanyImView {...props} /></CompanyImProvider>);
  return api;
}
const open = (id: string): Partial<CompanyImViewProps> => ({ initialSelection: { kind: 'conversation', id } });
const message = async (id: string) => (await screen.findAllByTestId('im-message')).find(m => m.dataset.message === id)!;

describe('company IM channels (M3)', () => {
  it('lists channel members under the title and adds / removes them', async () => {
    const api = mount({}, open('c-release'));
    const addMembers = vi.spyOn(api, 'addMembers');
    const removeMember = vi.spyOn(api, 'removeMember');
    fireEvent.click(await screen.findByTestId('im-title'));
    await waitFor(() => expect(screen.getByTestId('im-menu-members')).toHaveTextContent('Members · 6'));
    fireEvent.click(screen.getByTestId('im-menu-members'));
    const popover = screen.getByTestId('im-members');
    fireEvent.change(within(popover).getByTestId('im-members-search'), { target: { value: 'jun' } });
    fireEvent.click(within(popover).getByTestId('im-members-add-jun'));
    await waitFor(() => expect(addMembers).toHaveBeenCalledWith('c-release', ['m-jun']));
    const lena = (await within(screen.getByTestId('im-members')).findAllByTestId('im-member-row')).find(r => r.textContent?.includes('Lena'))!;
    fireEvent.click(within(lena).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(removeMember).toHaveBeenCalledWith('c-release', 'm-lena'));
  });

  it('opens the Thread drawer in the right slot with the root and replies', async () => {
    mount({}, open('c-release'));
    const root = await message('r3');
    fireEvent.click(within(root).getByTestId('im-replies'));
    const drawer = await screen.findByTestId('im-thread');
    await within(drawer).findByText(/I saw that flake/);
    expect(within(drawer).getByText('3 replies')).toBeInTheDocument();
    expect(within(drawer).getByTestId('im-also-send')).not.toBeChecked();
    fireEvent.click(within(drawer).getByTestId('im-thread-close'));
    expect(screen.queryByTestId('im-thread')).toBeNull();
  });

  it('shows read-only and deactivated profiles; a deactivated person cannot be messaged', async () => {
    mount({}, open('c-release'));
    fireEvent.click(within(await message('r5')).getByTestId('im-sender'));
    expect(await screen.findByTestId('im-profile-read-only')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('im-profile')).toBeNull());
    fireEvent.click(within(await message('r4')).getByTestId('im-sender'));
    expect(await screen.findByTestId('im-profile')).toHaveTextContent("A colleague’s bot. It runs on Priya's Mac mini");
  });

  it('holds the composer in a deactivated person’s DM', async () => {
    mount({}, open('d-sam'));
    fireEvent.click(within(await message('s1')).getByTestId('im-sender'));
    expect(await screen.findByTestId('im-profile-offboarded')).toBeInTheDocument();
    expect(screen.getByTestId('im-profile-message')).toBeDisabled();
    expect(screen.getByTestId('im-composer')).toHaveTextContent('Sam Ortiz’s account was deactivated');
  });

  it('opens a human DM from the directory', async () => {
    const api = mount({}, { initialSelection: { kind: 'directory' } });
    const openDm = vi.spyOn(api, 'openDm');
    fireEvent.click(await screen.findByTestId('im-directory-message-jun'));
    await waitFor(() => expect(screen.getByTestId('im-conversation').dataset.conversation).toBe('d-jun'));
    expect(openDm).toHaveBeenCalledWith('m-jun');
    expect(await screen.findByTestId('im-row-d-jun')).toBeInTheDocument();
  });

  it('filters the directory to Bots and marks deactivated people', async () => {
    mount({}, { initialSelection: { kind: 'directory' } });
    await screen.findAllByTestId('im-directory-row');
    expect(screen.getAllByTestId('im-offboarded')).toHaveLength(1);
    fireEvent.click(screen.getByRole('tab', { name: 'Bots' }));
    expect(screen.getAllByTestId('im-directory-row').map(r => r.textContent)).toEqual(expect.arrayContaining([expect.stringContaining('Triage')]));
    expect(screen.getAllByTestId('im-directory-row')).toHaveLength(4);
  });

  it('opts in to a channel from Browse channels', async () => {
    mount({}, { initialSelection: { kind: 'browse' } });
    fireEvent.click(await screen.findByTestId('im-join-c-infra'));
    await waitFor(() => expect(screen.getByTestId('im-conversation').dataset.conversation).toBe('c-infra'));
    expect(await screen.findByTestId('im-row-c-infra')).toBeInTheDocument();
  });

  it('creates a channel with members', async () => {
    const api = mount({}, { initialSelection: { kind: 'home' } });
    const create = vi.spyOn(api, 'createChannel');
    fireEvent.click(await screen.findByTestId('im-section-channels-add'));
    fireEvent.change(screen.getByTestId('im-new-channel-name'), { target: { value: 'Release Notes' } });
    fireEvent.click(screen.getByTestId('im-new-channel-create'));
    await waitFor(() => expect(create).toHaveBeenCalledWith({ name: 'release-notes', topic: '', member_ids: [] }));
    await waitFor(() => expect(screen.getByTestId('im-conversation').dataset.conversation).toBe('c-release-notes'));
  });
});

describe('send states and blocks', () => {
  it('renders pending and unknown deliveries; unknown offers Send again', () => {
    const again = vi.fn();
    const { rerender } = render(<DeliveryLine state="pending" onSendAgain={again} onDismiss={() => undefined} />);
    expect(screen.getByTestId('im-delivery')).toHaveTextContent('Sending…');
    rerender(<DeliveryLine state="unknown" onSendAgain={again} onDismiss={() => undefined} />);
    expect(screen.getByTestId('im-delivery')).toHaveTextContent('Not confirmed.');
    fireEvent.click(screen.getByRole('button', { name: 'Send again' }));
    expect(again).toHaveBeenCalled();
  });

  it('explains why sending is held', () => {
    const lena = FIXTURE_MEMBERS.find(m => m.handle === 'lena')!;
    const sam = FIXTURE_MEMBERS.find(m => m.handle === 'sam')!;
    expect(sendBlock({ canSend: true, disconnected: true })).toMatch(/reconnects/);
    expect(sendBlock({ canSend: true, disconnected: false, me: lena })).toMatch(/read-only/);
    expect(sendBlock({ canSend: true, disconnected: false, peer: sam })).toMatch(/deactivated/);
    expect(sendBlock({ canSend: false, disconnected: false })).toMatch(/isn’t available/);
    expect(sendBlock({ canSend: true, disconnected: false })).toBeNull();
  });

  it('mock: a thread reply can also post to the channel', async () => {
    const api = createMockCompanyImApi();
    await api.send('c-release', { body: 'pinned', root_id: 'r3', also_send_to_channel: true });
    const thread = await api.thread('c-release', 'r3');
    const top = await api.messages('c-release');
    expect(thread.ok && thread.value.messages.at(-1)?.body).toBe('pinned');
    expect(top.ok && top.value.messages.at(-1)?.body).toBe('pinned');
    expect(await api.browseChannels()).toEqual({ ok: true, value: [expect.objectContaining({ id: 'c-infra' })] });
  });
});
