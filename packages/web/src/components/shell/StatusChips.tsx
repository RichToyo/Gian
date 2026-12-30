import { useEffect, useRef, useState } from 'react';
import { CircleArrowUp } from 'lucide-react';
import type { RunnerInfo } from '@gian/shared';
import { useT } from '../../i18n/index.js';
import { confirm, toast } from '../../feedback.js';
import { desktopBridge, type GianDesktopUpdateState } from '../../desktop-bridge.js';
import type { WsState } from '../../ws.js';
import { Button, Spinner, Status, tip } from '../../ui/index.js';
import { ofInputMethod } from '../../ui/LiveInput.js';

/**
 * "Offline" at the foot of the rail (v0.8.4; it was a chip in the top bar)
 * while the Host is away. Informational: nothing is blocked while it shows;
 * messages go out once the Host is back. Clicking it shows the details.
 */
export function HostStatusChip({
  wsState,
  wsAttempt,
  authed,
  runner,
  onRetry,
}: {
  wsState: WsState;
  wsAttempt: number;
  authed: boolean;
  runner: RunnerInfo | null;
  onRetry?: () => void;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (event: PointerEvent) => {
      if (anchorRef.current?.contains(event.target as Node)) return;
      setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape' && !ofInputMethod(event)) setOpen(false); };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const state: 'ok' | 'reconnecting' | 'offline' =
    wsState === 'open' && authed ? 'ok'
    : wsState === 'connecting' ? 'reconnecting'
    : 'offline';
  if (state === 'ok') return null;

  return (
    <span ref={anchorRef} className="chip-anchor">
      <button
        type="button"
        className={`rail-go rail-status${open ? ' on' : ''}`}
        data-testid="runner-chip"
        data-state={state}
        aria-label={`${t('ide.offline')}: ${t('ide.reconnecting')}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        {...tip(`${t('ide.reconnecting')}\n${t('ide.reconnecting.tip')}`)}
        onClick={() => setOpen(value => !value)}
      >
        <span className="rail-ic"><Spinner inButton /><Status state="offline" as="dot" beside small className="rail-dot" /></span>
        <span className="rail-label">{t('ide.offline')}</span>
      </button>
      {open && (
        <div className="runner-pop chip-pop" role="dialog" aria-label={t('ide.reconnecting')}>
          <div className="runner-pop-head">
            <Status state={state === 'offline' ? 'offline' : 'busy'} as="dot" beside />
            <div className="runner-pop-host">
              <div className="runner-pop-name">{runner?.host ?? 'host'}</div>
              <div className="runner-pop-meta">
                {state === 'reconnecting'
                  ? `${t('dock.runner.reconnecting')} (${wsAttempt})…`
                  : t('dock.runner.disconnected')}
              </div>
            </div>
          </div>
          <p className="chip-pop-note">{t('ide.reconnecting.tip')}</p>
          {runner && (
            <dl className="runner-pop-list">
              <dt>{t('dock.runner.agents')}</dt><dd>{runner.agents} {t('dock.runner.running')}</dd>
              <dt>{t('dock.runner.disk')}</dt><dd>{runner.disk}</dd>
              <dt>Codex CLI</dt><dd>{runner.codex_version}</dd>
              <dt>Claude Code</dt><dd>{runner.cc_version}</dd>
              <dt>{t('dock.runner.workspaceRoot')}</dt><dd>{runner.ws_root}</dd>
            </dl>
          )}
          {onRetry && (
            <Button size="sm" onClick={() => { setOpen(false); onRetry(); }}>
              {t('ide.reconnecting.retry')}
            </Button>
          )}
        </div>
      )}
    </span>
  );
}

/** "Update" at the foot of the rail once the desktop app has downloaded one:
 *  a click asks to restart. */
export function UpdateReadyChip() {
  const t = useT();
  const updater = desktopBridge()?.updater;
  const [state, setState] = useState<GianDesktopUpdateState | null>(null);
  useEffect(() => {
    if (!updater) return;
    const unsubscribe = updater.onStateChanged(setState);
    void updater.getState().then(setState).catch(() => undefined);
    return unsubscribe;
  }, [updater]);
  if (!updater || state?.status !== 'downloaded') return null;
  const restart = async () => {
    const accepted = await confirm({
      title: t('settings.updates.installTitle'),
      message: t('settings.updates.installMessage'),
      confirmLabel: t('settings.updates.installConfirm'),
      cancelLabel: t('common.cancel'),
    });
    if (!accepted) return;
    if (!(await updater.install())) toast({ kind: 'error', message: t('settings.updates.installFailed') });
  };
  return (
    <button
      type="button"
      className="rail-go rail-status"
      data-testid="update-chip"
      aria-label={`${t('ide.updateReady')}: ${t('ide.updateRestart')}`}
      {...tip(`${t('ide.updateReady')}: ${t('ide.updateRestart')}${state.update?.version ? `\nGian ${state.update.version}` : ''}`)}
      onClick={() => void restart()}
    >
      <span className="rail-ic"><CircleArrowUp aria-hidden /><Status state="update" as="dot" beside small className="rail-dot" /></span>
      <span className="rail-label">{t('ide.update')}</span>
    </button>
  );
}
