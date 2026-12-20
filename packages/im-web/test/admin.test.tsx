import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import AdminApp from '../src/admin';
import { RouterProvider } from '../src/app/router';
import { SessionProvider } from '../src/stores/session';
import { createMockAdmin, type MockOptions } from '../src/admin/mock/server';

type Mock = ReturnType<typeof createMockAdmin>;
function renderConsole(path = '/im/admin/overview', options: MockOptions = {}, session?: (s: Mock['data']['session']) => Mock['data']['session'], prepare?: (data: Mock['data']) => void) {
  const mock = createMockAdmin(options);
  prepare?.(mock.data);
  vi.spyOn(globalThis, 'fetch').mockImplementation(mock.fetch as typeof fetch);
  history.replaceState({}, '', path);
  const value = session ? session(mock.data.session) : mock.data.session;
  render(<RouterProvider><SessionProvider><AdminApp session={value} /></SessionProvider></RouterProvider>);
  return mock;
}
const adminCalls = (mock: Mock) => mock.calls.filter(call => call.path.startsWith('/admin'));

describe('Admin Console shell', () => {
  it('blocks non-Owners before any admin request', async () => {
    const mock = renderConsole('/im/admin/overview', {}, s => ({ ...s, role: 'member', member: { ...s.member, role: 'member' } }));
    expect(screen.getByRole('heading', { name: 'Owner access only' })).toBeInTheDocument();
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(adminCalls(mock)).toHaveLength(0);
  });

  it('shows the five sections, a health line and no chat links', async () => {
    renderConsole();
    const nav = screen.getAllByRole('navigation', { name: 'Sections' })[0]!;
    for (const label of ['Overview', 'Hosts & Enrollment', 'Bot Employees', 'Channels & Storage', 'Account & Security']) expect(within(nav).getByRole('button', { name: new RegExp(label) })).toBeInTheDocument();
    expect(await screen.findByText('Healthy · up 18 d 6 h')).toBeInTheDocument();
    expect(screen.queryByText(/Back to IM/)).not.toBeInTheDocument();
    expect(document.querySelector('a[href^="/im/c/"], a[href^="/im/dm/"]')).toBeNull();
  });

  it('shows the health line as unreachable when the server stops answering', async () => {
    const mock = renderConsole();
    expect(await screen.findByText('Healthy · up 18 d 6 h')).toBeInTheDocument();
    mock.setOffline(true);
    await userEvent.setup().click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByTestId('health-line')).toHaveTextContent(/Unreachable/);
    expect(await screen.findByText(/Can’t reach/)).toBeInTheDocument();
  });
});

describe('Overview & Health', () => {
  it('renders status, connections, database and the Needs attention queue with actions', async () => {
    renderConsole();
    expect(await screen.findByText('2 Mac Hosts · 1 iPhone · 1 browser')).toBeInTheDocument();
    expect(screen.getByText('OK · 1.21 GB')).toBeInTheDocument();
    const queue = await screen.findByRole('region', { name: 'Needs attention' });
    expect(await within(queue).findByText('Old MacBook hasn’t checked in for 47 days')).toBeInTheDocument();
    expect(within(queue).getByText('Legacy Bot is a zombie')).toBeInTheDocument();
    expect(await within(queue).findByText('758 MB of attachments reclaimable')).toBeInTheDocument();
    // The fixture's latest non-completed backup is "empty" (0 bytes): not a failure.
    expect(within(queue).queryByText(/Backup failed/)).not.toBeInTheDocument();
    expect(within(queue).getByText('#test-sandbox idle for 9 days')).toBeInTheDocument();
    expect(within(queue).getByRole('button', { name: 'Unenroll' })).toBeInTheDocument();
  });

  it('offboards a zombie from Needs attention with handle and TOTP', async () => {
    const mock = renderConsole();
    const user = userEvent.setup();
    const queue = await screen.findByRole('region', { name: 'Needs attention' });
    await user.click(await within(queue).findByRole('button', { name: 'Offboard' }));
    const dialog = screen.getByRole('dialog', { name: 'Offboard Legacy Bot?' });
    const confirm = within(dialog).getByRole('button', { name: 'Offboard bot' });
    expect(confirm).toBeDisabled();
    await user.type(within(dialog).getByPlaceholderText('legacy'), 'legacy');
    expect(confirm).toBeDisabled();
    await user.type(within(dialog).getByLabelText('Authenticator code'), '123456');
    await user.click(confirm);
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(mock.calls.find(call => call.path === '/admin/members/mem_bot_leg/offboard')?.body).toEqual({ totp_code: '123456', confirm_handle: 'legacy' });
  });

  it('filters logs by level and never shows the APNs key', async () => {
    const mock = renderConsole();
    const user = userEvent.setup();
    expect(await screen.findByText('device dev_01H…Q2 closed: 4401 session revoked')).toBeInTheDocument();
    const levels = screen.getByRole('radiogroup', { name: 'Log level' });
    expect(within(levels).getAllByRole('radio').map(radio => radio.textContent)).toEqual(['All', 'Errors', 'Warnings']);
    await user.click(screen.getByRole('radio', { name: 'Warnings' }));
    await waitFor(() => expect(mock.calls.some(call => call.path === '/admin/server/logs?level=warn&limit=50')).toBe(true));
    await user.click(screen.getByRole('radio', { name: 'Errors' }));
    await waitFor(() => expect(mock.calls.some(call => call.path === '/admin/server/logs?level=error&limit=50')).toBe(true));
    await user.click(screen.getByRole('radio', { name: 'All' }));
    await waitFor(() => expect(mock.calls.filter(call => call.path === '/admin/server/logs?limit=50').length).toBeGreaterThanOrEqual(2));
    expect(mock.calls.filter(call => call.path.startsWith('/admin/server/logs')).every(call => !/level=(?!warn&|error&)/.test(call.path))).toBe(true);
    expect(await screen.findByText('On file (write-only)')).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/PRIVATE KEY/);
  });

  it('degrades calmly when the v1 endpoints are not deployed', async () => {
    renderConsole('/im/admin/overview', { missing: ['v1'] });
    expect((await screen.findAllByText('Not available on this server yet')).length).toBeGreaterThanOrEqual(3);
    expect(await screen.findByText('Work Mac')).toBeInTheDocument();
    expect(screen.getByTestId('health-line')).toHaveTextContent('Status not available');
  });
});

describe('Cmd-K palette', () => {
  it('opens with the shortcut, searches Hosts, runs with Enter and traps focus', async () => {
    renderConsole();
    const user = userEvent.setup();
    await screen.findByText('Work Mac');
    await user.keyboard('{Control>}k{/Control}');
    const dialog = screen.getByRole('dialog', { name: 'Command palette' });
    const input = within(dialog).getByRole('combobox');
    expect(input).toHaveFocus();
    await user.tab();
    expect(input).toHaveFocus();
    await user.type(input, 'old mac');
    const option = within(dialog).getAllByRole('option')[0]!;
    expect(option).toHaveTextContent(/^Old MacBookstale/);
    expect(option).toHaveAttribute('aria-selected', 'true');
    expect(input).toHaveAttribute('aria-activedescendant', option.id);
    await user.keyboard('{Enter}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(location.pathname).toBe('/im/admin/hosts');
    expect(await screen.findByRole('heading', { name: 'Hosts & Enrollment' })).toBeInTheDocument();
  });

  it('groups commands, moves with arrows and closes with Escape', async () => {
    renderConsole();
    const user = userEvent.setup();
    await user.click(screen.getAllByRole('button', { name: 'Search or run a command' })[0]!);
    const dialog = screen.getByRole('dialog', { name: 'Command palette' });
    expect(within(dialog).getByRole('group', { name: 'Commands' })).toBeInTheDocument();
    expect(within(dialog).getByRole('group', { name: 'Sections' })).toBeInTheDocument();
    const first = within(dialog).getAllByRole('option')[0]!;
    expect(first).toHaveAttribute('aria-selected', 'true');
    await user.keyboard('{ArrowDown}');
    expect(first).toHaveAttribute('aria-selected', 'false');
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});

describe('Hosts & Enrollment', () => {
  it('generates an enrollment code that is shown once', async () => {
    const mock = renderConsole('/im/admin/hosts');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'New enrollment code' }));
    const dialog = screen.getByRole('dialog', { name: 'New enrollment code' });
    await user.type(within(dialog).getByLabelText('Device name (optional)'), 'New Mac');
    await user.click(within(dialog).getByRole('button', { name: 'Create code' }));
    expect(await screen.findByTestId('invite-code')).toHaveTextContent('GIAN-7K4M-9P2Q-9K2T');
    expect(mock.calls.find(call => call.method === 'POST' && call.path === '/admin/invites')?.body).toEqual({ purpose: 'desktop_enrollment', target_name: 'New Mac', target_handle: null, target_member_id: null, ttl_seconds: 86400 });
    await user.click(screen.getByRole('button', { name: 'Copy' }));
    expect(await screen.findByRole('button', { name: 'Copied' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Done' }));
    expect(screen.queryByText('GIAN-7K4M-9P2Q-9K2T')).not.toBeInTheDocument();
  });

  it('surfaces the server error code and message when creating a code fails', async () => {
    const mock = renderConsole('/im/admin/hosts');
    const base = mock.fetch;
    vi.mocked(globalThis.fetch).mockImplementation(((input: RequestInfo | URL, init?: RequestInit) =>
      String(input).endsWith('/admin/invites') && init?.method === 'POST'
        ? Promise.resolve(Response.json({ error: { code: 'VALIDATION_ERROR', message: 'ttl_seconds is invalid.' } }, { status: 400 }))
        : base(input, init)) as typeof fetch);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'New enrollment code' }));
    const dialog = screen.getByRole('dialog', { name: 'New enrollment code' });
    await user.click(within(dialog).getByRole('button', { name: 'Create code' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('ttl_seconds is invalid. (VALIDATION_ERROR)');
    expect(screen.queryByTestId('invite-code')).not.toBeInTheDocument();
  });

  it('renames a Host with PATCH and unenrolls after a confirm', async () => {
    const mock = renderConsole('/im/admin/hosts');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Rename Mac mini' }));
    const field = screen.getByLabelText('New label for Mac mini');
    await user.clear(field);
    await user.type(field, 'Studio{Enter}');
    await waitFor(() => expect(mock.calls.find(call => call.method === 'PATCH' && call.path === '/admin/devices/dev_01HMACMINI')?.body).toEqual({ label: 'Studio' }));
    const row = document.getElementById('dev_01HHOMEMAC')!;
    await user.click(within(row).getByRole('button', { name: 'Unenroll' }));
    const dialog = screen.getByRole('dialog', { name: 'Unenroll Home Mac?' });
    expect(within(dialog).getByText(/Archivist, Night Shift/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Unenroll device' }));
    await waitFor(() => expect(mock.calls.some(call => call.path === '/admin/devices/dev_01HHOMEMAC/revoke')).toBe(true));
  });

  it('revokes an enrollment code only after a confirm', async () => {
    const mock = renderConsole('/im/admin/hosts');
    const user = userEvent.setup();
    const codes = (await screen.findByText('Enrollment codes')).closest('section')!;
    await user.click(await within(codes as HTMLElement).findByRole('button', { name: 'Revoke' }));
    const dialog = screen.getByRole('dialog', { name: /^Revoke code/ });
    expect(mock.calls.some(call => call.path.endsWith('/revoke') && call.path.startsWith('/admin/invites/'))).toBe(false);
    await user.click(within(dialog).getByRole('button', { name: 'Revoke code' }));
    await waitFor(() => expect(mock.calls.some(call => call.method === 'POST' && /^\/admin\/invites\/[^/]+\/revoke$/.test(call.path))).toBe(true));
  });

  it('shows the empty state when no Host is enrolled', async () => {
    renderConsole('/im/admin/hosts', { empty: true });
    expect(await screen.findByRole('heading', { name: 'Enroll your first Host' })).toBeInTheDocument();
  });

  it('shows the server’s own reason when a rename answers 404', async () => {
    renderConsole('/im/admin/hosts', { missing: ['rename'] });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Rename Work Mac' }));
    await user.type(screen.getByLabelText('New label for Work Mac'), ' 2{Enter}');
    expect(await screen.findByText('The requested admin endpoint was not found. (NOT_FOUND)')).toBeInTheDocument();
  });

  it('shows active invites as Active with a Revoke button, including legacy unused ones', async () => {
    renderConsole('/im/admin/hosts', {}, undefined, data => {
      data.invites.push({ ...data.invites[0]!, id: 'enr_legacy', code_suffix: 'L3GY', status: 'unused' });
    });
    const codes = (await screen.findByText('Enrollment codes')).closest('section') as HTMLElement;
    const active = await within(codes).findByText('····-X8RV');
    expect(within(active.closest('.li') as HTMLElement).getByText('Active')).toBeInTheDocument();
    expect(within(active.closest('.li') as HTMLElement).getByRole('button', { name: 'Revoke' })).toBeInTheDocument();
    const legacy = within(codes).getByText('····-L3GY').closest('.li') as HTMLElement;
    expect(within(legacy).getByText('Active')).toBeInTheDocument();
    expect(within(codes).getAllByRole('button', { name: 'Revoke' })).toHaveLength(2);
    const expired = within(codes).getByText('····-H7PL').closest('.li') as HTMLElement;
    expect(within(expired).getByText('Expired')).toBeInTheDocument();
    expect(within(expired).queryByRole('button', { name: 'Revoke' })).not.toBeInTheDocument();
  });
});

describe('Bot Employees', () => {
  it('keeps Remote-DM visibility and external channels as separate controls', async () => {
    const mock = renderConsole('/im/admin/bots');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('switch', { name: 'Remote DM for Review' }));
    await waitFor(() => expect(mock.calls.find(call => call.path === '/admin/bots/mem_bot_rev/dm-visibility')?.body).toEqual({ dm_visibility: 'public' }));
    expect(mock.calls.some(call => call.path.includes('/external-channels'))).toBe(false);
    await user.click(screen.getByRole('switch', { name: 'External channels for Review' }));
    await waitFor(() => expect(mock.calls.find(call => call.path === '/admin/bots/mem_bot_rev/external-channels')?.body).toEqual({ allowed: true }));
    expect(await within(document.getElementById('mem_bot_rev')!).findByText('Pending')).toBeInTheDocument();
  });

  it('disables the Remote DM toggle on servers without dm_visibility', async () => {
    renderConsole('/im/admin/bots', { missing: ['dm-visibility'] });
    expect(await screen.findByRole('switch', { name: 'Remote DM for Review' })).toBeDisabled();
    expect(screen.getByRole('switch', { name: 'External channels for Review' })).toBeEnabled();
  });

  it('shows the server detail when a bot write answers 404', async () => {
    const mock = renderConsole('/im/admin/bots');
    const base = mock.fetch;
    vi.mocked(globalThis.fetch).mockImplementation(((input: RequestInfo | URL, init?: RequestInit) =>
      String(input).endsWith('/external-channels') && init?.method === 'PATCH'
        ? Promise.resolve(Response.json({ error: { code: 'NOT_FOUND', message: 'bot not found' } }, { status: 404 }))
        : base(input, init)) as typeof fetch);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('switch', { name: 'External channels for Review' }));
    expect(await screen.findByText('bot not found (NOT_FOUND)')).toBeInTheDocument();
    expect(screen.queryByText('Not available on this server yet.')).not.toBeInTheDocument();
  });

  it('keeps the TOTP re-verification detail when offboarding is refused', async () => {
    renderConsole('/im/admin/overview');
    const user = userEvent.setup();
    const queue = await screen.findByRole('region', { name: 'Needs attention' });
    await user.click(await within(queue).findByRole('button', { name: 'Offboard' }));
    const dialog = screen.getByRole('dialog', { name: 'Offboard Legacy Bot?' });
    await user.type(within(dialog).getByPlaceholderText('legacy'), 'legacy');
    await user.type(within(dialog).getByLabelText('Authenticator code'), '000000');
    await user.click(within(dialog).getByRole('button', { name: 'Offboard bot' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('TOTP re-verification failed. (FORBIDDEN)');
    expect(within(dialog).queryByText(/permission/)).not.toBeInTheDocument();
  });

  it('filters zombies', async () => {
    renderConsole('/im/admin/bots');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Clean up 1 zombie' }));
    expect(screen.getByText('Legacy Bot')).toBeInTheDocument();
    expect(screen.queryByText('Dev Bot')).not.toBeInTheDocument();
  });
});

describe('Channels, DMs & Storage', () => {
  it('deletes a conversation only with confirm_name and TOTP', async () => {
    const mock = renderConsole('/im/admin/channels');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Delete #test-sandbox' }));
    const dialog = screen.getByRole('dialog', { name: 'Delete #test-sandbox?' });
    await user.type(within(dialog).getByPlaceholderText('test-sandbox'), 'test-sandbox');
    await user.type(within(dialog).getByLabelText('Authenticator code'), '654321');
    await user.click(within(dialog).getByRole('button', { name: 'Delete for everyone' }));
    await waitFor(() => expect(mock.calls.find(call => call.method === 'DELETE')?.body).toEqual({ confirm_name: 'test-sandbox', totp_code: '654321' }));
  });

  it('deletes an unnamed DM by typing its conversation id', async () => {
    const mock = renderConsole('/im/admin/channels');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('radio', { name: 'DMs 4' }));
    await user.click(screen.getByRole('button', { name: 'Delete Dev Bot' }));
    const dialog = screen.getByRole('dialog', { name: 'Delete DM with Dev Bot?' });
    const value = within(dialog).getByTestId('confirm-value');
    expect(value).toHaveTextContent('conv_dm_dev');
    expect(value.closest('.code')).toHaveClass('sm');
    await user.click(within(dialog).getByRole('button', { name: 'Copy' }));
    expect(await within(dialog).findByRole('button', { name: 'Copied' })).toBeInTheDocument();
    await expect(navigator.clipboard.readText()).resolves.toBe('conv_dm_dev');
    const field = within(dialog).getByLabelText(/Type its ID to confirm/);
    expect(field).toHaveClass('mono');
    const submit = within(dialog).getByRole('button', { name: 'Delete for everyone' });
    await user.type(field, 'Dev Bot');
    await user.type(within(dialog).getByLabelText('Authenticator code'), '654321');
    expect(submit).toBeDisabled();
    await user.clear(field);
    await user.type(field, 'conv_dm_dev');
    expect(submit).toBeEnabled();
    await user.click(submit);
    await waitFor(() => expect(mock.calls.find(call => call.method === 'DELETE')).toEqual({ method: 'DELETE', path: '/admin/channels/conv_dm_dev', body: { confirm_name: 'conv_dm_dev', totp_code: '654321' } }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('counts every storage category in the file total and the usage bar', async () => {
    const mock = renderConsole('/im/admin/channels');
    const card = (await screen.findByRole('img', { name: 'Attachment usage by category' })).closest('section') as HTMLElement;
    expect(within(card).getByText('10,583 files')).toBeInTheDocument();
    const segments = [...card.querySelectorAll<HTMLElement>('.bar i')];
    expect(segments.map(segment => segment.dataset.testid)).toEqual(mock.data.storage.categories.map(category => `seg-${category.id}`));
    const total = segments.reduce((sum, segment) => sum + Number.parseFloat(segment.style.width), 0);
    expect(total).toBeCloseTo(100, 0);
    expect(segments.filter(segment => segment.classList.contains('rc'))).toHaveLength(4);
    expect(within(card).getByText('Reclaimable', { selector: '.legend span' })).toBeInTheDocument();
  });

  it('shows completed backups as OK and an empty one calmly, not as a failure', async () => {
    renderConsole('/im/admin/channels');
    const card = (await screen.findByText('Database backups')).closest('section') as HTMLElement;
    expect(await within(card).findByText('Last backup OK')).toBeInTheDocument();
    expect(within(card).getAllByText('OK')).toHaveLength(3);
    expect(within(card).getByText('Empty')).toBeInTheDocument();
    expect(within(card).getByTestId('backup-empty-hint')).toHaveTextContent('wrote 0 bytes');
    expect(within(card).queryByText(/Failed|failed/)).not.toBeInTheDocument();
  });

  it('labels a failed or empty latest backup honestly', async () => {
    renderConsole('/im/admin/channels', {}, undefined, data => { data.backups.backups[0]!.status = 'failed'; data.backups.backups[1]!.status = 'empty'; });
    const card = (await screen.findByText('Database backups')).closest('section') as HTMLElement;
    expect(await within(card).findByText('Last backup failed')).toBeInTheDocument();
    expect(within(card).getByText('Failed')).toBeInTheDocument();
    expect(within(card).getAllByText('Empty')).toHaveLength(2);
  });

  it('lists DMs, toggles is_test, and cleans up reclaimable storage', async () => {
    const mock = renderConsole('/im/admin/channels');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('radio', { name: 'DMs 4' }));
    expect(screen.getByText('Dev Bot', { selector: 'b' })).toBeInTheDocument();
    await user.click(screen.getByRole('radio', { name: 'Channels 5' }));
    await user.click(screen.getByRole('switch', { name: 'Test conversation: #release' }));
    await waitFor(() => expect(mock.calls.find(call => call.path === '/admin/channels/conv_release')?.body).toEqual({ is_test: true }));
    await user.click(await screen.findByRole('button', { name: 'Clean up 758 MB' }));
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: /Delete 3,053 files/ }));
    await waitFor(() => expect(mock.calls.find(call => call.path === '/admin/storage/cleanup')?.body).toEqual({ categories: ['orphaned', 'archived_conversations', 'test_conversations', 'older_than_180_days'] }));
  });

  it('falls back to GET A/channels when GET A/conversations is not deployed', async () => {
    const mock = renderConsole('/im/admin/channels', { missing: ['conversations'] });
    expect(await screen.findByText('#general')).toBeInTheDocument();
    expect(screen.getByText('Counts and DMs are not available on this server yet')).toBeInTheDocument();
    expect(mock.calls.some(call => call.path === '/admin/channels')).toBe(true);
  });
});

describe('Account & Security', () => {
  it('changes the password through POST /v1/web/auth/password', async () => {
    const mock = renderConsole('/im/admin/account');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Change' }));
    const dialog = screen.getByRole('dialog', { name: 'Change password' });
    await user.type(within(dialog).getByLabelText('Current password'), 'old-password-example');
    await user.type(within(dialog).getByLabelText(/^New password/), 'a-new-long-password-1');
    await user.type(within(dialog).getByLabelText('Confirm new password'), 'a-new-long-password-1');
    await user.click(within(dialog).getByRole('button', { name: 'Change password' }));
    await waitFor(() => expect(mock.calls.find(call => call.path === '/auth/password')?.body).toEqual({ current_password: 'old-password-example', new_password: 'a-new-long-password-1' }));
  });

  it('requires TOTP to sign out all sessions and saves limits in bytes', async () => {
    const mock = renderConsole('/im/admin/account');
    const user = userEvent.setup();
    const size = await screen.findByLabelText('Maximum attachment size in MB');
    await user.clear(size);
    await user.type(size, '50');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mock.calls.find(call => call.method === 'PATCH' && call.path === '/admin/settings')?.body).toEqual({ max_attachment_bytes: 52428800 }));
    await user.click(screen.getByRole('button', { name: 'Sign out all' }));
    const dialog = screen.getByRole('dialog', { name: 'Sign out all Web sessions?' });
    expect(within(dialog).getByRole('button', { name: 'Sign out all' })).toBeDisabled();
    await user.type(within(dialog).getByLabelText('Authenticator code'), '012345');
    expect(within(dialog).getByRole('button', { name: 'Sign out all' })).toBeEnabled();
  });
});
