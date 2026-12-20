import { useState } from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { OtpInput, formatRecoveryCode } from '../src/components/OtpInput';
import { LoginPage } from '../src/features/auth/LoginPage';
import { SetupPage } from '../src/features/auth/SetupPage';
import { RouterProvider } from '../src/app/router';
import { SessionProvider, RequireRebind } from '../src/stores/session';
import fixture from '../src/mocks/fixtures/session.json';

function ControlledOtp({ complete }: { complete: (value: string) => void }) {
  return <OtpInput value="012345" onChange={() => undefined} onComplete={complete} />;
}

describe('authentication', () => {
  it('normalizes pasted OTP values and preserves leading zeros', async () => {
    const complete = vi.fn();
    let value = '';
    function Harness() { const [otp, setOtp] = useState(''); value = otp; return <OtpInput value={otp} onChange={setOtp} onComplete={complete} />; }
    render(<Harness />);
    const input = screen.getByLabelText('Authenticator code');
    fireEvent.paste(input, { clipboardData: { getData: () => '012-345' } });
    expect(value).toBe('012345');
    await waitFor(() => expect(complete).toHaveBeenCalledWith('012345'));
    expect(screen.getByDisplayValue('012345')).toHaveAttribute('autocomplete', 'one-time-code');
  });

  it('auto-submits a complete code', async () => {
    const complete = vi.fn();
    render(<ControlledOtp complete={complete} />);
    fireEvent.change(screen.getByLabelText('Authenticator code'), { target: { value: '123 456' } });
    await waitFor(() => expect(complete).toHaveBeenCalledWith('123456'));
  });

  it('formats recovery codes', () => {
    expect(formatRecoveryCode('ab12-cd345')).toBe('AB12C-D345');
  });

  it('submits company, password, and OTP in one request and remembers only company', async () => {
    const session = { ...fixture.session, csrf_token: 'test' };
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/session')) return Response.json(session);
      if (url.endsWith('/auth/login')) {
        expect(JSON.parse(String(init?.body))).toEqual({ company: 'richlogic', password: 'secret', totp_code: '012345' });
        return Response.json({ authenticated: true, must_rebind_totp: false, restricted: null });
      }
      throw new Error(url);
    });
    const user = userEvent.setup();
    render(<RouterProvider><SessionProvider><LoginPage /></SessionProvider></RouterProvider>);
    await user.type(await screen.findByLabelText('Company name'), 'richlogic');
    await user.type(screen.getByLabelText('Password', { selector: 'input' }), 'secret');
    await user.type(screen.getByLabelText('Authenticator code'), '012345');
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/v1/web/auth/login', expect.anything()));
    expect(localStorage.getItem('im.lastCompany')).toBe('richlogic');
    expect(localStorage.getItem('im.lastCompany')).not.toContain('secret');
  });

  it('forces a recovery-code session to rebind TOTP', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ ...fixture.session, must_rebind_totp: true }));
    render(<RouterProvider><SessionProvider><RequireRebind><div>Private IM</div></RequireRebind></SessionProvider></RouterProvider>);
    await waitFor(() => expect(location.pathname).toBe('/im/rebind-totp'));
    expect(screen.queryByText('Private IM')).not.toBeInTheDocument();
  });

  describe('first-time setup', () => {
    // A stand-in Gian-IM: /session is signed out until POST /auth/totp/confirm sets the cookie.
    function setupServer(options: { sessionAfterConfirm?: boolean } = {}) {
      let signedIn = false;
      const calls: string[] = [];
      const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const path = String(input).replace(/^\/v1\/web/, '');
        calls.push(`${init?.method ?? 'GET'} ${path}`);
        if (path === '/session') return signedIn ? Response.json({ ...fixture.session, csrf_token: 'csrf' }) : Response.json({ error: { code: 'INVALID_CREDENTIALS', message: 'Authentication is required.' } }, { status: 401 });
        if (path === '/auth/bootstrap/verify-token' || path === '/auth/register/verify-invite') return Response.json({ setup_id: 'setup_1', expires_at: '2026-12-19T11:00:00Z' });
        if (path === '/auth/bootstrap' || path === '/auth/register') return Response.json({ setup_id: 'setup_1' });
        if (path === '/auth/totp/setup') return Response.json({ secret: 'TESTSECRET', otpauth_url: '', qr_code_data_url: '' });
        if (path === '/auth/totp/confirm') {
          signedIn = options.sessionAfterConfirm !== false;
          return Response.json({ recovery_codes: ['AAAA1-BBBB', 'CCCC2-DDDD'], session: signedIn ? fixture.session : null });
        }
        return Response.json({ error: { code: 'NOT_FOUND', message: 'not found' } }, { status: 404 });
      });
      return { calls, fetchMock };
    }

    async function runSetup(invite = false) {
      const user = userEvent.setup();
      history.replaceState({}, '', invite ? '/im/join' : '/im/setup');
      render(<RouterProvider><SessionProvider><SetupPage invite={invite} /></SessionProvider></RouterProvider>);
      await user.type(await screen.findByLabelText(invite ? 'Invite code' : 'Init token'), 'ONE-TIME-CODE');
      await user.click(screen.getByRole('button', { name: 'Continue' }));
      if (!invite) await user.type(await screen.findByLabelText('Company name'), 'Lantern Works');
      await user.type(await screen.findByLabelText('Display name'), 'Owner');
      if (invite) await user.type(screen.getByLabelText('Handle'), 'owner');
      await user.type(screen.getByLabelText(/^Password/), 'a-long-enough-password');
      await user.type(screen.getByLabelText('Confirm password'), 'a-long-enough-password');
      await user.click(screen.getByRole('button', { name: 'Create account' }));
      await user.type(await screen.findByLabelText('Authenticator code'), '123456');
      await user.click(await screen.findByRole('checkbox', { name: /I saved these codes/ }));
      await user.click(screen.getByRole('button', { name: 'Open the Admin Console' }));
      return user;
    }

    it('loads the new session after the TOTP confirm before opening the Admin Console', async () => {
      const { calls } = setupServer();
      await runSetup();
      await waitFor(() => expect(location.pathname).toBe('/im/admin/overview'));
      const confirmed = calls.indexOf('POST /auth/totp/confirm');
      expect(confirmed).toBeGreaterThan(-1);
      expect(calls.slice(confirmed + 1)).toContain('GET /session');
      expect(calls).toContain('POST /auth/bootstrap/verify-token');
    });

    it('verifies a join invite at /auth/register/verify-invite', async () => {
      const { calls, fetchMock } = setupServer();
      await runSetup(true);
      expect(fetchMock).toHaveBeenCalledWith('/v1/web/auth/register/verify-invite', expect.objectContaining({ method: 'POST', body: JSON.stringify({ invite: 'ONE-TIME-CODE' }) }));
      expect(calls).not.toContain('POST /auth/register/verify');
      await waitFor(() => expect(location.pathname).toBe('/im/admin/overview'));
    });

    it('stays on setup with a way to sign in when no session comes back', async () => {
      setupServer({ sessionAfterConfirm: false });
      const user = await runSetup();
      expect(await screen.findByText(/Your account is ready, but signing in failed/)).toBeInTheDocument();
      expect(location.pathname).toBe('/im/setup');
      await user.click(screen.getByRole('button', { name: 'Go to sign in' }));
      await waitFor(() => expect(location.pathname).toBe('/im/login'));
    });
  });
});
