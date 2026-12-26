import { useCallback, useEffect, useRef, useState } from 'react';
import { Info, Monitor, ShieldCheck } from 'lucide-react';
import { desktopBridge } from '../desktop-bridge.js';
import { loadComputerUse, setComputerUseEnabled, type ComputerUseConnector } from './computer-use-api.js';
import { Switch } from '../ui/index.js';

const capabilities = ['Windows', 'Accessibility tree', 'Screenshots', 'Mouse and keyboard', 'Clipboard', 'Virtual display'];

export function ComputerUseCard() {
  return <ComputerUsePanel model={useComputerUse()} />;
}

export function useComputerUse() {
  const [state, setState] = useState<ComputerUseConnector | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const revision = useRef(0);
  const refresh = useCallback(async (signal?: AbortSignal) => {
    const current = ++revision.current;
    try {
      const next = await loadComputerUse(signal);
      if (current === revision.current && !signal?.aborted) setState(next);
    } catch (failure) {
      if (current === revision.current && !signal?.aborted) setError(failure instanceof Error ? failure.message : String(failure));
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
  useEffect(() => {
    if (!state?.enabled || busy) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) void refresh();
    }, 10000);
    return () => window.clearInterval(timer);
  }, [state?.enabled, busy, refresh]);
  const update = (enabled: boolean) => {
    ++revision.current;
    setBusy(true);
    setError(null);
    void setComputerUseEnabled(enabled).then(next => { ++revision.current; setState(next); }, failure => {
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
  return { state, busy, error, update, runPermissionAction };
}

export function ComputerUsePanel({ model }: { model: ReturnType<typeof useComputerUse> }) {
  const { state, busy, error, update, runPermissionAction } = model;
  const status = state?.status;
  const permissions = status?.permissions;
  const tools = status?.tools?.length ? status.tools : capabilities;
  const permissionsMissing = permissions
    ? permissions.screen_recording !== 'granted' || !permissions.accessibility
    : true;
  return (
    <section className="card8 c8-card" data-testid="computer-use-card">
      <div className="c8-card-head">
        <p className="cap8"><Monitor aria-hidden />Computer Use</p>
        <Switch checked={state?.enabled ?? false} disabled={!state || busy || !state.broker_available || (!state.enabled && !status?.installed)}
                label="Enable Computer Use" data-testid="computer-use-toggle" onCheckedChange={update} />
      </div>
      <p className="c8-line">Powered by Cua Driver{status?.version ? ' ' + status.version : ''} · Private bot DMs only</p>
      {status?.installed === false && <p className="c8-line" role="status">
        Not installed. Get Cua Driver from <a href={status.install_url} target="_blank" rel="noreferrer">official releases</a> and install {status.platform === 'darwin' ? 'CuaDriver.app in Applications' : 'cua-driver on your PATH'}. No CLI registration is needed.
      </p>}
      {status?.installed && <p className="c8-line">{status.binary_path} · Daemon: {status.daemon_running == null ? 'unknown' : status.daemon_running ? 'running' : 'not running'}</p>}
      {status?.installed && status.platform === 'darwin' && <>
        <p className="a8-note"><Info aria-hidden />Permissions for {status.permission_bundle === 'com.trycua.driver'
          ? 'CuaDriver.app (com.trycua.driver)' : status.permission_bundle ?? 'Cua Driver (identity unknown)'}</p>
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
            Grant driver permissions
          </button>}
          <button type="button" className="btn8" disabled={busy}
            data-testid="computer-use-open-permission-settings" onClick={() => { void runPermissionAction('settings'); }}>
            Open System Settings
          </button>
        </div>
      </>}
      <p className="a8-note"><ShieldCheck aria-hidden /><span>Emergency stop: <kbd>{status?.platform === 'darwin' ? 'Cmd' : 'Ctrl'}+Shift+Esc</kbd>. This immediately cancels active actions and disables Computer Use.</span></p>
      <div className="c8-tools" data-testid="computer-use-tools">
        {tools.map(tool => <code key={tool}>{tool}</code>)}
      </div>
      {state?.status?.emergency_stopped && <p className="a8-error" role="status">Emergency stop is active. Re-enable Computer Use to reset it.</p>}
      {state?.status_error && <p className="a8-error" role="status">{state.status_error}</p>}
      {error && <p className="a8-error" role="alert">{error}</p>}
    </section>
  );
}
