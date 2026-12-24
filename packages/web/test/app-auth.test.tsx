import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { login, whoAmI } from '../src/api.js';
import { useAppAuth } from '../src/controllers/use-app-auth.js';
import { createOperationHarness } from './operation-test-utils.js';

vi.mock('../src/api.js', () => ({
  whoAmI: vi.fn(),
  login: vi.fn(),
  logout: vi.fn(),
}));

const mockedWhoAmI = vi.mocked(whoAmI);
const mockedLogin = vi.mocked(login);

describe('useAppAuth', () => {
  beforeEach(() => {
    mockedWhoAmI.mockReset();
    mockedLogin.mockReset();
  });

  afterEach(() => {
    delete window.gianDesktop;
  });

  it('holds the app at login when the HTTP session is absent', async () => {
    mockedWhoAmI.mockResolvedValue(null);

    const { result } = renderHook(() => useAppAuth(vi.fn()));

    expect(result.current.status).toBe('checking');
    await waitFor(() => expect(result.current.status).toBe('login'));
  });

  it('admits an existing login and authenticates again via the auth.login operation sink', async () => {
    mockedWhoAmI.mockResolvedValue({ user: 'admin' });
    const existing = renderHook(() => useAppAuth(vi.fn()));

    await waitFor(() => expect(existing.result.current.status).toBe('authenticated'));
    existing.unmount();

    // Phase 3b: the settled identity arrives through the auth sink — a
    // confirmed auth.login run signs the app in (no more onLoginOk prop).
    mockedWhoAmI.mockResolvedValue(null);
    mockedLogin.mockResolvedValue({ user: 'admin' });
    const { dispatcher } = createOperationHarness();
    const fresh = renderHook(() => useAppAuth(dispatcher.dispatch));
    await waitFor(() => expect(fresh.result.current.status).toBe('login'));

    await act(async () => {
      dispatcher.dispatch('auth.login', { username: 'admin', password: 'pw' });
    });
    await waitFor(() => expect(fresh.result.current.status).toBe('authenticated'));
    expect(fresh.result.current.identity).toEqual({ provider: 'host', username: 'admin' });
  });

  it('signs out through the auth.logout operation', async () => {
    mockedWhoAmI.mockResolvedValue({ user: 'admin' });
    const { dispatcher } = createOperationHarness();
    const { result } = renderHook(() => useAppAuth(dispatcher.dispatch));

    await waitFor(() => expect(result.current.status).toBe('authenticated'));
    act(() => result.current.signOut());
    await waitFor(() => expect(result.current.status).toBe('login'));
    expect(result.current.identity).toBeNull();
  });

  it('opens the desktop through its Host identity and never reads a GitHub bridge (v0.8.4)', async () => {
    mockedWhoAmI.mockResolvedValue({ user: 'dev' });
    // An older preload (or a stale test double) may still expose the bridge:
    // the app ignores it, even when it reports a signed-in account.
    const getState = vi.fn().mockResolvedValue({
      status: 'signed_in',
      user: { id: 1, login: 'octocat', name: 'Octo', avatarUrl: 'https://example.test/a.png', profileUrl: 'https://example.test/octocat' },
    });
    window.gianDesktop = { appVariant: 'production', githubAuth: { getState } } as unknown as NonNullable<Window['gianDesktop']>;

    const { result } = renderHook(() => useAppAuth(vi.fn()));

    await waitFor(() => expect(result.current.status).toBe('authenticated'));
    expect(result.current.identity).toEqual({ provider: 'host', username: 'dev' });
    expect(getState).not.toHaveBeenCalled();
  });

  it('opens GianDev (no GitHub bridge) straight to the app', async () => {
    mockedWhoAmI.mockResolvedValue({ user: 'dev' });
    window.gianDesktop = { appVariant: 'development' } as NonNullable<Window['gianDesktop']>;
    const { result } = renderHook(() => useAppAuth(vi.fn()));
    await waitFor(() => expect(result.current.status).toBe('authenticated'));
    expect(result.current.identity).toEqual({ provider: 'host', username: 'dev' });
  });
});
