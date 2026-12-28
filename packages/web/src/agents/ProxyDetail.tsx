import { Download, ExternalLink, Package, RefreshCw, RotateCcw, Trash2, Wrench } from 'lucide-react';
import type { UserAgentStatus } from '@gian/shared';
import type { ProxyItem } from '../api.js';
import { AgentLogo, builtInAgentLogo } from '../components/AgentLogo.js';
import { useT } from '../i18n/index.js';
import { Alert, Button, Chip, ContentHead, PageBody, Row, Section, Status, tip, tipIfCut, useMenuButton, type ListPageFrame, type StatusState } from '../ui/index.js';
import { ProxyFailure } from './ProxyBanner.js';
import { ProxyRun, fill, stageLabel } from './ProxyProgress.js';
import {
  formatSize,
  homepageLabel,
  proxyErrorSlug,
  shortDate,
  shortSha,
  type AgentStatus,
  type ProxyUiState,
  type ProxyView,
} from './proxy-model.js';

export interface ProxyUser {
  agent: UserAgentStatus;
  status: AgentStatus;
  statusText: string;
  running: number;
}

const PILL: Record<ProxyUiState, { key: string; look: StatusState }> = {
  'not-installed': { key: 'agents.proxy.pill.notInstalled', look: 'off' },
  installing: { key: 'agents.proxy.pill.installing', look: 'busy' },
  installed: { key: 'agents.proxy.pill.installed', look: 'ready' },
  update: { key: 'agents.proxy.agent.update', look: 'update' },
  updating: { key: 'agents.proxy.pill.updating', look: 'busy' },
  failed: { key: 'agents.proxy.agent.failed', look: 'failed' },
  'update-failed': { key: 'agents.proxy.pill.updateFailed', look: 'failed' },
  incompatible: { key: 'agents.proxy.agent.incompatible', look: 'failed' },
  removing: { key: 'agents.proxy.pill.removing', look: 'busy' },
};

/**
 * An integration (agents-page.md §11.3; the 2-file signed catalog of 0.8.3): a
 * header with the built-in logo, its name with the menu, its state and what can
 * be done now; then what Gian knows about it, the run of an install, who uses
 * it, and at the end Roll back… and Uninstall…. The catalog has no guide
 * documents and no logos, so the page reads neither.
 */
export function ProxyDetail({
  item, view, users, homepage, rollbackOffered, syncing, back, canOpenUpdates,
  onInstall, onRetry, onCheck, onRollback, onUninstall, onGianUpdates, onOpenAgent,
}: {
  item: ProxyItem;
  view: ProxyView;
  users: ProxyUser[];
  /** The product's https homepage or docs link; null hides it. */
  homepage: string | null;
  rollbackOffered: boolean;
  syncing: boolean;
  back: ListPageFrame['back'];
  canOpenUpdates: boolean;
  onInstall: (mode: 'install' | 'update') => void;
  onRetry: () => void;
  onCheck: () => void;
  onRollback: () => void;
  onUninstall: () => void;
  onGianUpdates: () => void;
  onOpenAgent: (agentId: string) => void;
}) {
  const t = useT();
  const name = view.name;
  const state = view.state;
  const running = state === 'installing' || state === 'updating' || state === 'removing';
  const installed = Boolean(view.installedVersion) && state !== 'not-installed' && state !== 'installing' && state !== 'failed';
  const pill = PILL[state];
  const size = formatSize(view.downloadSize);
  const sha = shortSha(view.sha256);
  const canRollback = rollbackOffered && installed && !running;
  const removable = installed && !item.installation.bundled;
  const canUninstall = removable && !running;
  const canCheck = !running && !view.localBuild && (state === 'installed' || state === 'update' || state === 'update-failed');
  const busyReason = running ? t(state === 'removing' ? 'agents.proxy.busy.removing' : 'agents.proxy.busy.installing') : null;

  const menu = useMenuButton(() => [
    { id: 'check', label: t('agents.proxy.action.check'), icon: RefreshCw, disabled: !canCheck || syncing, onSelect: onCheck },
    ...(rollbackOffered && installed ? [{ id: 'rollback', label: t('agents.proxy.action.rollback'), icon: RotateCcw, disabled: !canRollback, onSelect: onRollback }] : []),
    ...(removable ? [{ id: 'uninstall', label: t('agents.proxy.action.uninstall'), icon: Trash2, danger: true, disabled: !canUninstall, onSelect: onUninstall }] : []),
  ], { label: fill(t('agents.proxy.detail.more'), { name }) });

  const mainButton = (() => {
    if (running) return null;
    switch (state) {
      case 'not-installed':
        return <Button variant="primary" size="sm" icon={<Download />} {...tipIfCut()} data-testid="proxy-action-install" onClick={() => onInstall('install')}>{t('agents.proxy.action.install')}</Button>;
      case 'update':
        return view.localBuild ? null : (
          <Button variant="primary" size="sm" icon={<Download />} {...tipIfCut()} data-testid="proxy-action-update" onClick={() => onInstall('update')}>
            {fill(t('agents.proxy.action.update'), { latest: view.latestVersion ?? '' })}
          </Button>
        );
      case 'failed':
      case 'update-failed':
        return <Button variant="primary" size="sm" icon={<RotateCcw />} {...tipIfCut()} data-testid="proxy-action-retry" onClick={onRetry}>{t('agents.proxy.action.retry')}</Button>;
      case 'incompatible':
        return canOpenUpdates
          ? <Button variant="primary" size="sm" icon={<RefreshCw />} {...tipIfCut()} data-testid="proxy-gian-updates" onClick={onGianUpdates}>{t('agents.proxy.action.gianUpdates')}</Button>
          : null;
      default:
        return view.localBuild ? <Chip tone="neutral" icon={<Wrench />} {...tipIfCut()}>{t('agents.proxy.row.localBuild')}</Chip> : (
          <Button size="sm" icon={<RefreshCw />} {...tipIfCut()} busy={syncing}
                  data-testid="proxy-action-refresh" onClick={onCheck}>
            {t('agents.proxy.action.check')}
          </Button>
        );
    }
  })();

  const versionValue = (() => {
    if (state === 'update' && view.latestVersion) {
      return (
        <>
          {view.installedVersion}
          {' · '}<strong>{fill(t('agents.proxy.detail.available'), { latest: view.latestVersion })}</strong>
          {size && ` · ${size}`}
        </>
      );
    }
    if (!installed) {
      return (
        <>
          {view.latestVersion ?? '—'}
          {size && ` · ${fill(t('agents.proxy.detail.download'), { size })}`}
        </>
      );
    }
    if (rollbackOffered && view.previousVersion) {
      return (
        <>
          {view.installedVersion}
          {' · '}<span data-testid="proxy-version-previous">{fill(t('agents.proxy.detail.keptForRollback'), { version: view.previousVersion })}</span>
        </>
      );
    }
    return view.installedVersion;
  })();

  const slug = proxyErrorSlug(view.errorCode);
  const hosts = item.compatibility.hostVersions;
  const worksWith = [
    hosts.length > 0 ? `Gian ${hosts.join(', ')}` : null,
    item.compatibility.protocolRange ? fill(t('agents.proxy.detail.protocol'), { range: item.compatibility.protocolRange }) : null,
  ].filter(Boolean).join(' · ');
  const runtimeVersion = item.installation.latestRuntimeVersion;
  const released = shortDate(item.installation.latestReleasedAt);
  const logo = builtInAgentLogo(item.pluginId);

  const fact = (label: string, value: React.ReactNode, testId?: string) => (
    <Row label={t(label)} inline control={<span className="ui-row-value" {...tipIfCut()} data-testid={testId}>{value}</span>} />
  );

  return (
    <div className="page-entry" data-testid="proxy-detail-panel" data-proxy={item.pluginId} data-state={state}>
      <ContentHead
        back={back}
        mark={<span data-testid="proxy-logo" data-logo={logo ? 'built-in' : 'fallback'}>{logo ? <AgentLogo proxy={null} logo={logo} fallback={name} size={20} /> : <Package />}</span>}
        title={fill(t('agents.proxy.detail.title'), { name })}
        menu={menu}
        titleTestId="proxy-more"
        actions={mainButton}
      >
        <Status state={pill.look} as="chip" data-testid="proxy-status-pill">{t(pill.key)}</Status>
        {homepage && (
          <span className="content-head-about">
            <a className="agent-home" href={homepage} target="_blank" rel="noopener noreferrer" data-testid="proxy-homepage" {...tip(fill(t('agents.proxy.detail.homepage'), { name }))}>
              {homepageLabel(homepage)}<ExternalLink aria-hidden />
            </a>
          </span>
        )}
      </ContentHead>

      <PageBody label={fill(t('agents.proxy.detail.title'), { name })}>
        {(state === 'failed' || state === 'update-failed') && (
          <Alert tone="danger" title={t(`agents.proxy.error.${slug}.title`)} data-testid="proxy-error">
            <ProxyFailure view={view} slug={slug}>
              {state === 'update-failed' && view.installedVersion && (
                <p>{fill(t('agents.proxy.detail.stillActive'), { version: view.installedVersion })}</p>
              )}
            </ProxyFailure>
          </Alert>
        )}
        {state === 'incompatible' && (
          <Alert tone="danger" title={t('agents.proxy.banner.incompatible.title')} data-testid="proxy-incompatible">{view.incompatibleReason}</Alert>
        )}

        <Section title={t('agents.proxy.detail.card')} about={fill(t('agents.proxy.detail.subtitle'), { name })} aria-busy={running || undefined} data-testid="proxy-card">
          {(state === 'installing' || state === 'updating') && (
            <Row
              data-testid="proxy-progress"
              label={fill(t(state === 'updating' ? 'agents.proxy.detail.updating' : 'agents.proxy.detail.installing'), {
                latest: view.targetVersion ?? view.latestVersion ?? '',
                stage: stageLabel(t, view).toLowerCase(),
              })}
              help={state === 'updating' && fill(t('agents.proxy.detail.restartNote'), { name })}
            >
              <ProxyRun view={view} />
            </Row>
          )}
          {state === 'removing' && <Row data-testid="proxy-removing" label={<Status state="busy">{t('agents.proxy.detail.removing')}</Status>} />}
          {fact('agents.proxy.detail.version', versionValue, 'proxy-version')}
          {fact('agents.proxy.detail.verifiedLabel', item.installation.bundled
            ? <Status state="ready">{t('agents.proxy.row.bundled')}</Status>
            : view.localBuild
              ? <Status state="off">{t('agents.proxy.row.localBuild')}</Status>
              : installed && sha
                ? <Status state="ready" data-testid="proxy-verified">{fill(t('agents.proxy.detail.verified'), { short: sha })}</Status>
                : t('agents.proxy.detail.verifiedOnInstall'))}
          {worksWith && fact('agents.proxy.detail.worksWith', worksWith)}
          {runtimeVersion && fact('agents.proxy.detail.certifiedRuntime', `${name} ${runtimeVersion}`)}
          {installed && fact('agents.proxy.detail.launchArgs', t(view.launchArgs ? 'agents.proxy.detail.launchArgsYes' : 'agents.proxy.detail.launchArgsNo'), 'proxy-launch-args')}
          {state === 'update' && view.latestVersion && released && (
            <Row data-testid="proxy-about" label={fill(t('agents.proxy.detail.about'), { latest: view.latestVersion })} inline
                 control={<span className="ui-row-value">{fill(t('agents.proxy.detail.released'), { date: released })}</span>} />
          )}
        </Section>

        <Section title={t('agents.proxy.detail.usedBy')} data-testid="proxy-used-by">
          {users.length === 0 ? <Row label={<span className="ui-row-help">{t('agents.proxy.detail.unused')}</span>} /> : users.map(user => (
            <Row
              key={user.agent.id}
              leading={<AgentLogo proxy={user.agent.proxy ?? user.agent.pluginId} fallback={name} size={20} />}
              label={user.agent.name}
              help={(
                <>
                  <Status state={user.status.look}>{user.statusText}</Status>
                  {user.running > 0 && ` · ${fill(t(user.running === 1 ? 'agents.proxy.detail.running.one' : 'agents.proxy.detail.running.many'), { n: user.running })}`}
                </>
              )}
              inline
              control={<Button size="sm" aria-label={`${t('agents.proxy.detail.openAgent')} ${user.agent.name}`} onClick={() => onOpenAgent(user.agent.id)}>{t('agents.proxy.detail.openAgent')}</Button>}
            />
          ))}
        </Section>

        {removable && (
          <Section foot={<span id={`proxy-busy-${item.pluginId}`}>{busyReason ?? t('agents.proxy.uninstall.hint')}</span>} data-testid="proxy-actions">
            <div className="ui-section-acts">
              {rollbackOffered && (
                <Button size="sm" icon={<RotateCcw />} data-testid="proxy-action-rollback" disabled={!canRollback}
                        aria-describedby={busyReason ? `proxy-busy-${item.pluginId}` : undefined} onClick={onRollback}>
                  {t('agents.proxy.action.rollback')}
                </Button>
              )}
              <Button variant="danger-soft" size="sm" icon={<Trash2 />} data-testid="proxy-action-uninstall" disabled={!canUninstall}
                      aria-describedby={busyReason ? `proxy-busy-${item.pluginId}` : undefined} onClick={onUninstall}>
                {t('agents.proxy.action.uninstall')}
              </Button>
            </div>
          </Section>
        )}
      </PageBody>
    </div>
  );
}
