import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { desktopBridge } from '../desktop-bridge.js';
import { changeComputerUseInstall, installRuns, loadComputerUse, setComputerUseEnabled, type ComputerUseConnector } from './computer-use-api.js';
import { formatProgress } from '../agents/proxy-model.js';
import { confirm } from '../feedback.js';
import { useT } from '../i18n/index.js';
import { Alert, Button, Meter, Row, Section, Status, Switch } from '../ui/index.js';
import { agentPermissionsInFront } from './agent-permissions.js';
import { ToolNames, say } from './connector-parts.js';

/** What the installer says when the download is not what its makers published: cut off, damaged or changed. */
const DAMAGED = /mismatch|digest or size|Truncated|code signature|archive entry/;

export function useComputerUse() {
  const [state, setState] = useState<ComputerUseConnector | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** The last read failed; the next good one takes this away. */
  const [unread, setUnread] = useState<string | null>(null);
  const revision = useRef(0);
  const refresh = useCallback(async (signal?: AbortSignal) => {
    const current = ++revision.current;
    try {
      const next = await loadComputerUse(signal);
      if (current === revision.current && !signal?.aborted) { setState(next); setUnread(null); }
    } catch (failure) {
      if (current === revision.current && !signal?.aborted) setUnread(failure instanceof Error ? failure.message : String(failure));
    }
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    void refresh(controller.signal);
    // The pages with connectors listen once for being in front again.
    const onFocus = () => { void refresh(); agentPermissionsInFront(); };
    window.addEventListener('focus', onFocus);
    return () => {
      controller.abort();
      window.removeEventListener('focus', onFocus);
    };
  }, [refresh]);
  const running = installRuns(state);
  useEffect(() => {
    if ((!state?.enabled && !running) || busy) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) void refresh();
    }, running ? 1000 : 10000);
    return () => window.clearInterval(timer);
  }, [state?.enabled, running, busy, refresh]);
  const change = (request: () => Promise<ComputerUseConnector>) => {
    ++revision.current;
    setBusy(true);
    setError(null);
    void request().then(next => { ++revision.current; setState(next); }, failure => {
      setError(failure instanceof Error ? failure.message : String(failure));
    }).finally(() => setBusy(false));
  };
  const update = (enabled: boolean) => change(() => setComputerUseEnabled(enabled));
  const install = (what: 'install' | 'remove') => change(() => changeComputerUseInstall(what));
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
  return { state, busy, error: error ?? unread, update, install, runPermissionAction };
}

/** The driver is not there: Gian installs it where it can, and says how far it is; otherwise where to get it. */
function MissingDriver({ model: { state, busy, install } }: { model: ReturnType<typeof useComputerUse> }) {
  const t = useT();
  const status = state!.status;
  const run = state!.install;
  const releases = status?.install_url && <a href={status.install_url} target="_blank" rel="noreferrer">{t('conn8.cu.releases')}</a>;
  if (run && installRuns(state)) {
    const loading = run.state === 'downloading' && run.total_bytes > 0;
    const words = t(`conn8.cu.install.${run.state}`);
    return (
      <Row label={run.target_version ? `Cua Driver ${run.target_version}` : 'Cua Driver'} data-testid="computer-use-installing"
           help={loading ? `${words} ${formatProgress(run.bytes_downloaded, run.total_bytes)}` : words}>
        <Meter share={loading ? run.progress_percent / 100 : null} label={words} />
        <span className="visually-hidden" role="status">{words}</span>
      </Row>
    );
  }
  if (state!.install_supported) {
    return (
      <Row role="status" label={t('conn8.notInstalled')} help={<>{t('conn8.cu.install.gian')} {releases}.</>}
           control={<Button size="sm" disabled={busy} data-testid="computer-use-install" onClick={() => install('install')}>{t(run?.state === 'error' ? 'conn8.cu.install.again' : 'conn8.cu.install')}</Button>} />
    );
  }
  return (
    <Row role="status" label={t('conn8.notInstalled')} help={(
      <>{t('conn8.cu.get')} {releases} {t(status?.platform === 'darwin' ? 'conn8.cu.install.mac' : 'conn8.cu.install.path')}</>
    )} />
  );
}

export function ComputerUsePanel({ model, agents }: { model: ReturnType<typeof useComputerUse>; /** Which agents may use it. */ agents?: ReactNode }) {
  const t = useT();
  const { state, busy, error, update, install, runPermissionAction } = model;
  const status = state?.status;
  const permissions = status?.permissions;
  // The Host names them once Computer Use is on.
  const tools = status?.tools?.length ? status.tools : null;
  const mac = status?.platform === 'darwin';
  const permissionsMissing = permissions
    ? permissions.screen_recording !== 'granted' || !permissions.accessibility
    : true;
  const remove = async () => {
    if (await confirm({ title: t('conn8.cu.remove.title'), message: t('conn8.cu.remove.message'), confirmLabel: t('conn8.cu.remove.do'), danger: true })) install('remove');
  };
  return (
    <>
      {status?.emergency_stopped && <Alert small tone="warning">{t('conn8.cu.stopped')}</Alert>}
      {state?.status_error && <Alert small tone="danger" role="status">{state.status_error}</Alert>}
      {error && <Alert small tone="danger">{error}</Alert>}
      {state?.install?.state === 'error' && <Alert small tone="danger" data-testid="computer-use-install-error">{DAMAGED.test(state.install.error ?? '') ? t('conn8.cu.install.damaged') : `${t('conn8.cu.install.failed')} ${state.install.error ?? ''}`}</Alert>}
      <Section data-testid="computer-use-card">
        <Row label={t('conn8.cu.on')} help={say(t, 'conn8.cu.by', { version: status?.version ?? '' }).replace('  ', ' ')} control={(
          <Switch checked={state?.enabled ?? false} disabled={!state || busy || !state.broker_available || (!state.enabled && !status?.installed)}
                  label={t('conn8.cu.on')} data-testid="computer-use-toggle" onCheckedChange={update} />
        )} />
        {(status?.installed === false || installRuns(state)) && <MissingDriver model={model} />}
        {status?.installed && !installRuns(state) && (
          <Row label={t('conn8.cu.driver')} help={<code className="mono">{status.binary_path}</code>}
               control={(
                 <>
                   <Status state={status.daemon_running ? 'ready' : 'off'}>{t(status.daemon_running == null ? 'conn8.cu.daemon.unknown' : status.daemon_running ? 'conn8.cu.daemon.on' : 'conn8.cu.daemon.off')}</Status>
                   {state?.managed_install && <Button size="sm" variant="danger-soft" disabled={busy} data-testid="computer-use-remove" onClick={() => { void remove(); }}>{t('conn8.cu.remove')}</Button>}
                 </>
               )} />
        )}
      </Section>
      {agents}
      {status?.installed && mac && (
        <Section title={t('conn8.cu.permissions')} data-testid="computer-use-permissions"
                 about={say(t, 'conn8.cu.permissions.for', { app: status.permission_bundle === 'com.trycua.driver' ? 'CuaDriver.app (com.trycua.driver)' : status.permission_bundle ?? t('conn8.cu.permissions.unknownApp') })}>
          <Row inline label={t('conn8.cu.screen')} control={<Status state={permissions?.screen_recording === 'granted' ? 'ready' : 'failed'}>{permissions?.screen_recording ?? 'unknown'}</Status>} />
          <Row inline label={t('conn8.cu.accessibility')} control={<Status state={permissions?.accessibility ? 'ready' : 'failed'}>{permissions?.accessibility ? 'granted' : 'not granted'}</Status>} />
          <div className="ui-section-acts">
            {permissionsMissing && <Button size="sm" disabled={busy} data-testid="computer-use-request-permissions" onClick={() => { void runPermissionAction('request'); }}>{t('conn8.cu.grant')}</Button>}
            <Button size="sm" disabled={busy} data-testid="computer-use-open-permission-settings" onClick={() => { void runPermissionAction('settings'); }}>{t('conn8.cu.system')}</Button>
          </div>
        </Section>
      )}
      <Section title={t('conn8.emergencyStop')}>
        <Row inline label={t('conn8.cu.stop.line')} control={<kbd>{mac ? 'Cmd' : 'Ctrl'}+Shift+Esc</kbd>} />
      </Section>
      {tools ? <Section title={say(t, 'conn8.tools.n', { n: tools.length })}><ToolNames names={tools} testId="computer-use-tools" /></Section>
        : <Section title={t('conn8.cu.can')} about={t('conn8.cu.can.list')} />}
    </>
  );
}
