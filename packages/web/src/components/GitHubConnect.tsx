import { useEffect, useRef, useState } from 'react';
import type {
  GitHubAuthError,
  GitHubAuthUnavailableReason,
  GitHubDeviceAuthorization,
} from '@gian/shared';
import { desktopBridge } from '../desktop-bridge.js';
import { useOperationDispatch, useOperationRun } from '../operations/use-operations.js';
import { useT } from '../i18n/index.js';
import { GitHubDeviceAuthorization as GitHubDeviceAuthorizationPanel } from './GitHubDeviceAuthorization.js';

/**
 * Optional GitHub connection for production desktops (Settings › Account and
 * the getting-started guide). It dispatches the pending `auth.githubLogin`
 * device flow; the connected identity reaches App through the auth sink.
 * Renders nothing where the desktop has no GitHub bridge (GianDev, browser).
 */
export function GitHubConnect({ compact = false }: { compact?: boolean }) {
  const t = useT();
  const dispatch = useOperationDispatch();
  const githubAuth = desktopBridge()?.githubAuth;
  const attemptRef = useRef(0);
  const [authorization, setAuthorization] = useState<GitHubDeviceAuthorization | null>(null);
  const [unavailable, setUnavailable] = useState<GitHubAuthUnavailableReason | null>(null);
  const [error, setError] = useState<GitHubAuthError | null>(null);
  const [phase, setPhase] = useState<'checking' | 'idle' | 'starting' | 'waiting'>('checking');
  const [loginRun, setLoginRun] = useState<{ runId: string; attempt: number } | null>(null);
  const run = useOperationRun(loginRun?.runId);

  useEffect(() => {
    let alive = true;
    void githubAuth?.getState().then(state => {
      if (!alive) return;
      setUnavailable(state.status === 'unavailable' ? state.reason : null);
      setPhase('idle');
    }).catch(() => {
      if (!alive) return;
      setError('network');
      setPhase('idle');
    });
    return () => {
      alive = false;
      attemptRef.current += 1;
      void githubAuth?.cancel();
    };
  }, [githubAuth]);

  // A failure returns to idle with its error code; a stale attempt
  // (cancelled or superseded) ignores the outcome. Success connects through
  // the auth sink, which swaps this control for the connected profile.
  useEffect(() => {
    if (!loginRun || !run || run.phase !== 'failed') return;
    if (loginRun.attempt !== attemptRef.current) return;
    setLoginRun(null);
    setAuthorization(null);
    setPhase('idle');
    setError((run.error ?? 'network') as GitHubAuthError);
  }, [loginRun, run?.phase, run?.error]);

  if (!githubAuth) return null;

  function connect() {
    const attempt = ++attemptRef.current;
    setError(null);
    setAuthorization(null);
    setPhase('starting');
    const dispatched = dispatch('auth.githubLogin', {
      onAuthorization: (next: GitHubDeviceAuthorization) => {
        if (attempt !== attemptRef.current) return;
        setAuthorization(next);
        setPhase('waiting');
      },
    });
    setLoginRun({ runId: dispatched.id, attempt });
  }

  function cancel() {
    attemptRef.current += 1;
    void githubAuth?.cancel();
    setAuthorization(null);
    setError(null);
    setPhase('idle');
  }

  const message = unavailable
    ? t(`login.github.unavailable.${unavailable}`)
    : error ? t(`login.github.error.${error}`) : null;

  return (
    <div className={`github-connect${compact ? ' compact' : ''}`}>
      {authorization ? (
        <GitHubDeviceAuthorizationPanel authorization={authorization} onCancel={cancel} />
      ) : (
        <button
          className="btn secondary github-connect-button"
          type="button"
          disabled={phase !== 'idle' || unavailable !== null}
          onClick={connect}
        >
          <GitHubMark />
          {phase === 'starting' || phase === 'checking'
            ? t('login.github.starting')
            : t('settings.account.connectGitHub')}
        </button>
      )}
      {message && <p className="s2-help github-connect-error" role="alert">{message}</p>}
    </div>
  );
}

export function GitHubMark() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden className="github-mark">
      <path fill="currentColor" d="M12 .7a11.5 11.5 0 0 0-3.64 22.4c.58.1.79-.25.79-.56v-2.23c-3.22.7-3.9-1.37-3.9-1.37-.52-1.34-1.28-1.7-1.28-1.7-1.05-.72.08-.7.08-.7 1.16.08 1.77 1.19 1.77 1.19 1.03 1.77 2.7 1.26 3.36.96.1-.75.4-1.26.73-1.55-2.57-.29-5.27-1.28-5.27-5.68 0-1.26.45-2.28 1.19-3.09-.12-.29-.52-1.46.11-3.05 0 0 .97-.31 3.16 1.18a10.9 10.9 0 0 1 5.76 0c2.2-1.49 3.16-1.18 3.16-1.18.63 1.59.23 2.76.11 3.05.74.81 1.19 1.83 1.19 3.09 0 4.41-2.71 5.38-5.29 5.67.42.36.79 1.07.79 2.16v3.2c0 .31.21.67.8.56A11.5 11.5 0 0 0 12 .7Z" />
    </svg>
  );
}
