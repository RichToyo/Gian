import { useState } from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { OtpInput, formatRecoveryCode } from '../src/components/OtpInput';
import { LoginPage } from '../src/features/auth/LoginPage';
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
});
