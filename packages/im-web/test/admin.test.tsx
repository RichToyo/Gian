import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import AdminApp from '../src/admin';
import type { SessionResponse } from '../src/api/contract';
import sessionFixture from '../src/mocks/fixtures/session.json';
import fixture from '../src/mocks/fixtures/admin.json';

const ownerSession = sessionFixture.session as SessionResponse;

function mockAdminFetch(override?: (url: string, init?: RequestInit) => Response | undefined) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input);
    const custom = override?.(url, init);
    if (custom) return custom;
    if (url.includes('/admin/members?') || url.endsWith('/admin/members')) return Response.json(fixture.members);
    if (url.includes('/devices')) return Response.json(fixture.devices);
    if (url.includes('/sessions')) return Response.json(fixture.sessions);
    if (url.includes('/admin/invites')) return Response.json(fixture.invites);
    if (url.includes('/admin/channels')) return Response.json(fixture.channels);
    if (url.includes('/admin/bots')) return Response.json(fixture.bots);
    if (url.includes('/admin/audit')) return Response.json(fixture.audit);
    if (url.includes('/admin/settings')) return Response.json(fixture.settings);
    throw new Error(`Unexpected request: ${url}`);
  });
}

function open(path: string) {
  history.replaceState({}, '', path);
}

describe('Company Admin', () => {
  it('blocks non-Owners before any admin request', () => {
    const fetchMock = mockAdminFetch();
    const session = { ...ownerSession, role: 'member' as const, member: { ...ownerSession.member, role: 'member' as const } };
    render(<AdminApp session={session} />);
    expect(screen.getByRole('heading', { name: 'Access denied — Owner only' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Back to IM' })).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('protects the current Owner from self-removal', async () => {
    mockAdminFetch();
    open('/im/admin/members');
    render(<AdminApp session={ownerSession} />);
    expect(await screen.findByRole('heading', { name: 'Account & Devices' })).toBeInTheDocument();
    expect(screen.getAllByText('Owner').length).toBeGreaterThanOrEqual(1);
    const button = await screen.findByRole('button', { name: 'Offboard member' });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute('title', 'You cannot offboard yourself.');
  });

  it('renders Owner role, active session count, and formatted last active timestamp', async () => {
    mockAdminFetch((url) => {
      if (url.endsWith('/admin/members')) {
        return Response.json({
          members: [{
            member: { id: 'mem-1', kind: 'human', handle: 'toyo', display_name: 'Toyo', avatar_url: null, role: 'owner', status: 'active', last_active_at: '2026-12-17T11:00:00Z' },
            device_count: 2,
            session_count: 1,
            current: true,
          }],
          next_cursor: null,
        });
      }
    });
    open('/im/admin/members');
    render(<AdminApp session={{ ...ownerSession, member: { ...ownerSession.member, id: 'mem-1' } }} />);
    expect(await screen.findByText('1 account · 1 active session')).toBeInTheDocument();
    expect(screen.getAllByText('Owner').length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByText('Never')).not.toBeInTheDocument();
  });

  it('requires TOTP re-verification to revoke all Web sessions', async () => {
    mockAdminFetch();
    open('/im/admin/members');
    const user = userEvent.setup();
    render(<AdminApp session={ownerSession} />);
    await user.click(await screen.findByRole('button', { name: 'Sign out all Web sessions' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText(/including this one/)).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Sign out all' })).toBeDisabled();
    await user.type(within(dialog).getByLabelText('Confirm with your authenticator code'), '012345');
    expect(within(dialog).getByRole('button', { name: 'Sign out all' })).toBeEnabled();
  });

  it('shows a new desktop enrollment invite plaintext once and hides multi-user fields', async () => {
    let sentBody: Record<string, unknown> = {};
    mockAdminFetch((url, init) => {
      if (url.endsWith('/admin/invites') && init?.method === 'POST') {
        sentBody = JSON.parse(String(init.body)) as Record<string, unknown>;
        return Response.json({ invite: { ...fixture.invites.invites[0], purpose: sentBody.purpose, code_suffix: 'NEW4' }, code: 'GIAN-ONE-TIME-NEW4' });
      }
    });
    open('/im/admin/invites');
    const user = userEvent.setup();
    render(<AdminApp session={ownerSession} />);
    await user.click(await screen.findByRole('button', { name: 'Create invite' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByRole('heading', { name: 'Add a Desktop device' })).toBeInTheDocument();
    expect(within(dialog).queryByText(/Remote Web registration/)).not.toBeInTheDocument();
    expect(within(dialog).queryByLabelText(/Target display name/)).not.toBeInTheDocument();
    expect(within(dialog).queryByLabelText(/Reserved handle/)).not.toBeInTheDocument();
    expect(within(dialog).getByText(/The enrolled Desktop device will be attached to your account\./)).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Create invite' }));
    expect(await screen.findByText('GIAN-ONE-TIME-NEW4')).toBeInTheDocument();
    expect(sentBody.purpose).toBe('desktop_enrollment');
    expect(sentBody.target_name).toBeNull();
    expect(sentBody.target_handle).toBeNull();
    expect(sentBody.target_member_id).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Done' }));
    expect(screen.queryByText('GIAN-ONE-TIME-NEW4')).not.toBeInTheDocument();
  });

  it('surfaces real ApiError code and message when creating an invite fails', async () => {
    let sentBody: Record<string, unknown> = {};
    mockAdminFetch((url, init) => {
      if (url.endsWith('/admin/invites') && init?.method === 'POST') {
        sentBody = JSON.parse(String(init.body)) as Record<string, unknown>;
        return Response.json({ error: { code: 'VALIDATION_ERROR', message: 'ttl_seconds is invalid.' } }, { status: 400 });
      }
    });
    open('/im/admin/invites');
    const user = userEvent.setup();
    render(<AdminApp session={ownerSession} />);
    await user.click(await screen.findByRole('button', { name: 'Create invite' }));
    const dialog = screen.getByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Create invite' }));
    expect(await within(dialog).findByText('VALIDATION_ERROR: ttl_seconds is invalid.')).toBeInTheDocument();
    expect(sentBody.purpose).toBe('desktop_enrollment');
  });

  it('keeps Bots read-only except external channel policy and shows pending sync', async () => {
    mockAdminFetch((url, init) => {
      if (url.includes('/external-channels') && init?.method === 'PATCH') return Response.json({ bot: { ...fixture.bots.bots[0], external_channels_allowed: false, external_channels_pending: true } });
    });
    open('/im/admin/channels');
    const user = userEvent.setup();
    render(<AdminApp session={ownerSession} />);
    await user.click(await screen.findByRole('tab', { name: 'Bots' }));
    await user.click(await screen.findByRole('switch', { name: 'Allow external channels for Pa' }));
    expect(await screen.findAllByText('Pending sync')).toHaveLength(2);
    expect(screen.queryByText(/prompt editor/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /memory/i })).not.toBeInTheDocument();
  });

  it('applies the failed-login audit metric as a filter', async () => {
    mockAdminFetch();
    open('/im/admin/audit');
    const user = userEvent.setup();
    render(<AdminApp session={ownerSession} />);
    expect(await screen.findAllByText('invite.created')).toHaveLength(2);
    await user.click(screen.getByRole('button', { name: /Failed logins/ }));
    await waitFor(() => expect(screen.queryByText('invite.created')).not.toBeInTheDocument());
    expect(screen.getAllByText('auth.login_failed')).toHaveLength(2);
    expect(screen.getByLabelText('Outcome')).toHaveValue('failure');
  });

  it('shows a dirty settings save bar and converts MB to bytes', async () => {
    let savedBody: Record<string, unknown> = {};
    mockAdminFetch((url, init) => {
      if (url.endsWith('/admin/settings') && init?.method === 'PATCH') {
        savedBody = JSON.parse(String(init.body));
        return Response.json({ settings: { ...fixture.settings.settings, ...savedBody } });
      }
    });
    open('/im/admin/settings');
    const user = userEvent.setup();
    render(<AdminApp session={ownerSession} />);
    const size = await screen.findByLabelText('Maximum attachment size in MB');
    await user.clear(size);
    await user.type(size, '50');
    expect(screen.getByText('You have unsaved changes')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(savedBody.max_attachment_bytes).toBe(52428800));
    expect(screen.queryByText('You have unsaved changes')).not.toBeInTheDocument();
  });
});
