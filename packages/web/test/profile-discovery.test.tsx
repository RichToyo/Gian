import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { LocaleProvider } from '../src/i18n/index.js';
import { applyHostProfileUpdated, hostIdentityApi, hydrateHostIdentity } from '../src/identity/identity-api.js';
import { getV08Prefs, resetV08Prefs } from '../src/settings/prefs-adapter.js';
import { StartDmDialog } from '../src/conversations/StartDmDialog.js';
import { ChannelBrowserDialog } from '../src/bots/groups/ChannelBrowserDialog.js';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const wrap = (node: React.ReactNode) => <LocaleProvider locale="en">{node}</LocaleProvider>;

beforeEach(() => { resetV08Prefs(); });
afterEach(() => { vi.unstubAllGlobals(); });

describe('host-backed owner profiles', () => {
  it('hydrates from the Host and applies remote WS updates to the fast cache', async () => {
    const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(json({ display_name: 'Device A', persisted: true, look: { kind: 'letter', color: 'teal' } })));
    vi.stubGlobal('fetch', fetchMock);
    await hydrateHostIdentity();
    expect(getV08Prefs().owner).toEqual({ name: 'Device A', avatar: { kind: 'letter', color: 'teal' } });
    applyHostProfileUpdated({ profile: { display_name: 'Device B', look: { kind: 'letter', color: 'plum' } } });
    expect(getV08Prefs().owner.name).toBe('Device B');
    expect(getV08Prefs().owner.avatar.color).toBe('plum');

    await hostIdentityApi.saveOwner({ name: 'Saved everywhere', avatar: { kind: 'letter', color: 'rose' } });
    const put = fetchMock.mock.calls.at(-1)!;
    expect(put[0]).toBe('/api/profile');
    expect(put[1].method).toBe('PUT');
    expect(JSON.parse(put[1].body)).toEqual({ display_name: 'Saved everywhere', look: { kind: 'letter', color: 'rose' } });
  });
});

describe('remote discovery dialogs', () => {
  it('includes a remote human and opens an existing DM without creating another', async () => {
    const onOpen = vi.fn();
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/im/dm/search')) return Promise.resolve(json({ dms: [{ can_dm: true, connected: true, conversation_id: 'conv_existing', member: { kind: 'human', is_local: false, id: 'mem_teammate', display_name: 'Remote Teammate', handle: 'teammate', host_label: 'Studio' } }] }));
      return Promise.resolve(json({ bots: [] }));
    });
    vi.stubGlobal('fetch', fetchMock);
    render(wrap(<StartDmDialog bots={[]} onClose={() => undefined} onOpen={onOpen} />));
    const choice = await screen.findByRole('button', { name: /Remote Teammate/ });
    expect(choice).toHaveTextContent('Online');
    expect(choice).toHaveTextContent('Open existing conversation');
    fireEvent.click(choice);
    await waitFor(() => expect(onOpen).toHaveBeenCalledWith('conv_existing'));
    expect(fetchMock.mock.calls.filter(call => String(call[0]).includes('/api/im/dm?') || String(call[0]).endsWith('/api/im/dm'))).toHaveLength(0);
  });

  it('Start DM says that there are no bots yet, and "No matching bots" only for words', async () => {
    vi.stubGlobal('fetch', vi.fn((url: string) => Promise.resolve(json(url.includes('dm/search') ? { dms: [] } : { bots: [] }))));
    render(wrap(<StartDmDialog bots={[]} onClose={() => undefined} onOpen={() => undefined} />));
    expect(await screen.findByText('No bots yet.')).toBeInTheDocument();
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'inb' } });
    expect(screen.getByText('No matching bots')).toBeInTheDocument();
  });

  it('searches public channels and exposes create, join, and open actions', async () => {
    const onJoin = vi.fn();
    const onCreate = vi.fn();
    const fetchMock = vi.fn(async (url: string) => json(!url.includes('/channels/search') ? { conversations: [], total: 0 } : { channels: [
      { conversation: { id: 'conv_public', name: 'engineering', topic: 'Build and release' }, joined: false, member_count: 12 },
      { conversation: { id: 'conv_joined', name: 'general' }, joined: true, member_count: 30 },
    ] }));
    vi.stubGlobal('fetch', fetchMock);
    render(wrap(<ChannelBrowserDialog busy={false} onJoin={onJoin} onRestore={vi.fn()} onCreate={onCreate} onClose={() => undefined} />));
    expect(await screen.findByRole('button', { name: /engineering/ })).toHaveTextContent('Join');
    expect(screen.getByRole('button', { name: /general/ })).toHaveTextContent('Open');
    fireEvent.click(screen.getByRole('button', { name: /engineering/ }));
    expect(onJoin).toHaveBeenCalledWith('conv_public');
    fireEvent.click(screen.getByRole('button', { name: 'Create channel' }));
    expect(onCreate).toHaveBeenCalled();
  });
});
