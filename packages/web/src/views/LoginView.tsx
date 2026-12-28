import { useEffect, useState } from 'react';
import { AUTH_INVALID_CREDENTIALS } from '../operations/auth.js';
import { useOperationDispatch, useOperationRun } from '../operations/use-operations.js';
import { useT } from '../i18n/index.js';
import { Alert, Button, Field, Input } from '../ui/index.js';

/**
 * Password login for a browser on a password-protected Host. The desktop
 * never shows it: its own Host needs no password.
 * Phase 3b (UI Operation Layer): it dispatches the pending `auth.login`
 * operation (entity `auth:current`); the settled identity reaches App
 * through the auth sink wired by use-app-auth.
 */
export function LoginView() {
  return <PasswordLoginView />;
}

function PasswordLoginView() {
  const t = useT();
  const dispatch = useOperationDispatch();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  // Busy state is the in-flight auth.login run (Phase 3b), not a local flag.
  const [runId, setRunId] = useState<string>();
  const run = useOperationRun(runId);
  const loading = run?.phase === 'pending';

  useEffect(() => {
    if (!run || run.phase !== 'failed') return;
    setError(
      run.error === AUTH_INVALID_CREDENTIALS
        ? t('login.error.invalid')
        : t('login.error.network'),
    );
  }, [run?.phase, run?.error, t]);

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    setRunId(dispatch('auth.login', { username, password }).id);
  }

  return (
    <div className="login-shell">
      <div className="login-card">
        <h1 className="login-brand">Gian</h1>
        <form className="login-form" onSubmit={handleSubmit}>
          <Field label={t('login.username.label')}>
            <Input
              id="username"
              type="text"
              autoComplete="username"
              autoFocus
              value={username}
              onChange={e => setUsername(e.target.value)}
              disabled={loading}
              required
            />
          </Field>
          <Field label={t('login.password.label')}>
            <Input
              id="password"
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={e => setPassword(e.target.value)}
              disabled={loading}
              required
            />
          </Field>
          {error && <Alert tone="danger">{error}</Alert>}
          <Button variant="primary" className="login-submit" type="submit" busy={loading}>
            {loading ? t('login.submitting') : t('login.submit')}
          </Button>
        </form>
      </div>
    </div>
  );
}
