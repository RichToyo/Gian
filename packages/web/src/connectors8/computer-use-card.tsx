import { useCallback, useEffect, useState } from 'react';
import { Info, Monitor, ShieldCheck } from 'lucide-react';
import { desktopBridge } from '../desktop-bridge.js';
import { loadComputerUse, setComputerUseEnabled, type ComputerUseConnector } from './computer-use-api.js';
import { Toggle8 } from './ConnectorsV8.js';

export const COMPUTER_USE_TOOLS = [
  'computer.status', 'computer.screenshot', 'computer.mouse',
  'computer.keyboard', 'computer.windows', 'computer.wait',
];

export function ComputerUseCard() {
  const [state, setState] = useState<ComputerUseConnector | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const refresh = useCallback(async (signal?: AbortSignal) => {
    try {
      setState(await loadComputerUse(signal));
    } catch (failure) {
      if (!signal?.aborted) setError(failure instanceof Error ? failure.message : String(failure));
    }
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    void refresh(controller.signal);
    const onFocus = () => { void refresh(); };
    window.addEventListener('focus', onFocus);
    return () => {
      controller.abort();
      window.removeEventListener('focus', onFocus);
    };
  }, [refresh]);
  const update = (enabled: boolean) => {
    setBusy(true);
    setError(null);
    void setComputerUseEnabled(enabled).then(setState, failure => {
      setError(failure instanceof Error ? failure.message : String(failure));
    }).finally(() => setBusy(false));
  };
  const runPermissionAction = async (action: 'request' | 'settings') => {
    const api = desktopBridge()?.computerUse;
    if (!api) {
      setError('Permission requests are available in the Gian desktop app.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const result = action === 'request' ? await api.requestPermissions() : await api.openPermissionSettings();
      if (!result.supported) setError('macOS permissions are not supported on this platform.');
      await refresh();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  };
  const permissions = state?.status?.permissions;
  const permissionsMissing = permissions
    ? permissions.screen_recording !== 'granted' || !permissions.accessibility
    : true;
  return (
    <section className="card8 c8-card" data-testid="computer-use-card">
      <div className="c8-card-head">
        <p className="cap8"><Monitor aria-hidden />Computer Use</p>
        <Toggle8 on={state?.enabled ?? false} disabled={!state || busy || !state.broker_available}
                 label="Enable Computer Use" testId="computer-use-toggle" onChange={update} />
      </div>
      <p className="c8-line">Control macOS apps with native screenshots, mouse, keyboard, and window primitives. Available only in private DM sessions.</p>
      <div className="c8-health-line" data-testid="computer-use-permissions">
        <span className="pill8 c8-health" data-health={permissions?.screen_recording === 'granted' ? 'alive' : 'unreachable'}>
          Screen Recording: {permissions?.screen_recording ?? 'unknown'}
        </span>
        <span className="pill8 c8-health" data-health={permissions?.accessibility ? 'alive' : 'unreachable'}>
          Accessibility: {permissions?.accessibility ? 'granted' : 'not granted'}
        </span>
      </div>
      <div className="c8-health-line">
        {permissionsMissing && <button type="button" className="btn8" disabled={busy}
          data-testid="computer-use-request-permissions" onClick={() => { void runPermissionAction('request'); }}>
          Request permission
        </button>}
        <button type="button" className="btn8" disabled={busy}
          data-testid="computer-use-open-permission-settings" onClick={() => { void runPermissionAction('settings'); }}>
          Open System Settings
        </button>
      </div>
      <p className="a8-note"><Info aria-hidden />Allow Gian in Privacy &amp; Security. macOS may require restarting Gian after you enable Screen Recording.</p>
      <p className="a8-note"><ShieldCheck aria-hidden />Emergency stop: <kbd>Cmd+Shift+Esc</kbd>. This immediately cancels active actions and disables Computer Use.</p>
      <div className="c8-tools" data-testid="computer-use-tools">
        {COMPUTER_USE_TOOLS.map(tool => <code key={tool}>{tool}</code>)}
      </div>
      {state?.status?.emergency_stopped && <p className="a8-error" role="status">Emergency stop is active. Re-enable Computer Use to reset it.</p>}
      {state?.status_error && <p className="a8-error" role="status">{state.status_error}</p>}
      {error && <p className="a8-error" role="alert">{error}</p>}
    </section>
  );
}
