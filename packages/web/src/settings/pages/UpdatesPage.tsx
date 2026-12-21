import { useEffect, useState } from 'react';
import type { GianDesktopUpdateState } from '../../desktop-bridge.js';
import { desktopBridge } from '../../desktop-bridge.js';
import { confirm, toast } from '../../feedback.js';
import { useT } from '../../i18n/index.js';
import { Button, Card, Row, Section } from '../../ui/index.js';
import type { SettingsPageProps } from '../registry.js';
import { SettingsPageBody } from './page-kit.js';

const DISABLED_STATE: GianDesktopUpdateState = {
  status: 'disabled',
  trigger: null,
  update: null,
  progress: null,
  error: null,
};

/**
 * Settings › Updates & About (v0.8.2 WS-3b): the installed version, the
 * desktop updater's state, Check now (with its disabled reason right
 * under it, audit S-16) and Restart and install after a confirm. Checks
 * only on a user action. Was the Updates half of General › More ›
 * Notifications & Updates.
 */
export function UpdatesPage({ config }: SettingsPageProps) {
  return (
    <SettingsPageBody testId="settings8-updates" sections={['updates']} config={config}>
      {() => <UpdatesBody />}
    </SettingsPageBody>
  );
}

function UpdatesBody() {
  const t = useT();
  const desktop = desktopBridge();
  const updater = desktop?.updater;
  const [state, setState] = useState<GianDesktopUpdateState>(DISABLED_STATE);

  useEffect(() => {
    if (!updater) return;
    const unsubscribe = updater.onStateChanged(setState);
    void updater.getState().then(setState);
    return unsubscribe;
  }, [updater]);

  async function checkNow() {
    if (!updater) return;
    const result = await updater.check();
    setState(result.state);
  }

  async function restartAndInstall() {
    if (!updater) return;
    const accepted = await confirm({
      title: t('settings.updates.installTitle'),
      message: t('settings.updates.installMessage'),
      confirmLabel: t('settings.updates.installConfirm'),
      cancelLabel: t('common.cancel'),
    });
    if (!accepted) return;
    if (!(await updater.install())) {
      toast({ kind: 'error', message: t('settings.updates.installFailed') });
    }
  }

  const busy = state.status === 'checking' || state.status === 'downloading';
  const version = state.update?.version;
  const status = (
    <span className="set-update-status" data-testid="settings8-update-status">
      <span>{t(`settings.updates.status.${state.status}`)}</span>
      {version && state.status !== 'up-to-date' && <span> · v{version}</span>}
      {state.status === 'downloading' && state.progress && <span> · {Math.round(state.progress.percent)}%</span>}
      {state.status === 'error' && state.error && <span className="set-update-error">{state.error}</span>}
    </span>
  );

  return (
    <Section id="settings-section-updates" data-settings-section="updates">
      <Card>
        {desktop?.appVersion && (
          <Row
            label={t('settings.updates.currentVersion')}
            control={<span className="set-value mono">v{desktop.appVersion}</span>}
          />
        )}
        <Row
          label={t('settings.updates.automatic')}
          help={status}
          control={state.status === 'downloaded' ? (
            <Button size="sm" variant="primary" onClick={() => { void restartAndInstall(); }}>
              {t('settings.updates.restartInstall')}
            </Button>
          ) : (
            <Button
              size="sm"
              disabled={!updater || state.status === 'disabled' || busy}
              onClick={() => { void checkNow(); }}
            >
              {busy ? t('settings.updates.checking') : t('settings.updates.checkNow')}
            </Button>
          )}
        />
      </Card>
      <p className="set-foot">{t('settings.updates.help')}</p>
    </Section>
  );
}
