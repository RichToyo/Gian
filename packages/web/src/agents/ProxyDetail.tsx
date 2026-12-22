import { useState } from 'react';
import {
  AlertTriangle, BookOpen, ChevronLeft, Download, MoreHorizontal, Package, RefreshCw, RotateCcw, Trash2, Wrench,
} from 'lucide-react';
import type { UserAgentStatus } from '@gian/shared';
import type { ProxyItem } from '../api.js';
import { AgentLogo } from '../components/AgentLogo.js';
import { useAnchoredMenu } from '../components/ContextMenu.js';
import { useT } from '../i18n/index.js';
import { Button, Card, Chip, Dialog, IconButton, cx, type Tone } from '../ui/index.js';
import { ProxyBar, ProxySteps, Spinner, StatusWord, fill, stageLabel } from './ProxyProgress.js';
import { CatalogDocBody } from './catalog-docs.js';
import {
  formatSize,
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

type GuideKey = 'overview' | 'setup' | 'usage' | 'troubleshooting';
const GUIDES: GuideKey[] = ['overview', 'setup', 'usage', 'troubleshooting'];

const PILL: Record<ProxyUiState, { key: string; tone: Tone; busy?: boolean }> = {
  'not-installed': { key: 'agents.proxy.pill.notInstalled', tone: 'neutral' },
  installing: { key: 'agents.proxy.pill.installing', tone: 'accent', busy: true },
  installed: { key: 'agents.proxy.pill.installed', tone: 'success' },
  update: { key: 'agents.proxy.agent.update', tone: 'accent' },
  updating: { key: 'agents.proxy.pill.updating', tone: 'accent', busy: true },
  failed: { key: 'agents.proxy.agent.failed', tone: 'danger' },
  'update-failed': { key: 'agents.proxy.pill.updateFailed', tone: 'danger' },
  incompatible: { key: 'agents.proxy.agent.incompatible', tone: 'danger' },
  removing: { key: 'agents.proxy.pill.removing', tone: 'neutral', busy: true },
};

/**
 * A Proxy (agents-page.md §11.3): header with its state and ⋯ menu, the
 * Proxy card (version, verification, compatibility, certified runtime,
 * launch arguments; its one button follows the state; the five steps and
 * "Removing…" show inside), About *latest* in P4, Used by, Guides, and the
 * quiet Roll back… / Uninstall… at the bottom.
 */
export function ProxyDetail({
  item, view, users, rollbackOffered, docGeneration, syncing, showBack, onBack, canOpenUpdates,
  onInstall, onRetry, onCheck, onRollback, onUninstall, onGianUpdates, onOpenAgent,
}: {
  item: ProxyItem;
  view: ProxyView;
  users: ProxyUser[];
  rollbackOffered: boolean;
  docGeneration: number | null;
  syncing: boolean;
  showBack: boolean;
  onBack: () => void;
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
  const openMenu = useAnchoredMenu();
  const [guide, setGuide] = useState<GuideKey | null>(null);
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

  function menu(anchor: Element) {
    openMenu(anchor, [
      { id: 'check', label: t('agents.proxy.action.check'), icon: RefreshCw, disabled: !canCheck || syncing, onSelect: onCheck },
      ...(rollbackOffered && installed ? [{ id: 'rollback', label: t('agents.proxy.action.rollback'), icon: RotateCcw, disabled: !canRollback, onSelect: onRollback }] : []),
      ...(removable ? [{ id: 'uninstall', label: t('agents.proxy.action.uninstall'), icon: Trash2, danger: true, disabled: !canUninstall, onSelect: onUninstall }] : []),
    ]);
  }

  const mainButton = (() => {
    if (running) return null;
    switch (state) {
      case 'not-installed':
        return <Button variant="primary" icon={<Download />} data-testid="proxy-action-install" onClick={() => onInstall('install')}>{t('agents.proxy.action.install')}</Button>;
      case 'update':
        return view.localBuild ? null : (
          <Button variant="primary" icon={<Download />} data-testid="proxy-action-update" onClick={() => onInstall('update')}>
            {fill(t('agents.proxy.action.update'), { latest: view.latestVersion ?? '' })}
          </Button>
        );
      case 'failed':
      case 'update-failed':
        return <Button variant="primary" icon={<RotateCcw />} data-testid="proxy-action-retry" onClick={onRetry}>{t('agents.proxy.action.retry')}</Button>;
      case 'incompatible':
        return canOpenUpdates
          ? <Button variant="primary" icon={<RefreshCw />} data-testid="proxy-gian-updates" onClick={onGianUpdates}>{t('agents.proxy.action.gianUpdates')}</Button>
          : null;
      default:
        return view.localBuild ? <Chip tone="neutral" icon={<Wrench />}>{t('agents.proxy.row.localBuild')}</Chip> : (
          <Button variant="secondary" icon={syncing ? <Spinner /> : <RefreshCw />} disabled={syncing}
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
          {' · '}<strong className="agp-acc">{fill(t('agents.proxy.detail.available'), { latest: view.latestVersion })}</strong>
          {size && <span className="agp-muted"> · {size}</span>}
        </>
      );
    }
    if (!installed) {
      return (
        <>
          {view.latestVersion ?? '—'}
          {size && <span className="agp-muted"> · {fill(t('agents.proxy.detail.download'), { size })}</span>}
        </>
      );
    }
    if (rollbackOffered && view.previousVersion) {
      return (
        <>
          {view.installedVersion}
          {' · '}<span className="agp-muted" data-testid="proxy-version-previous">{fill(t('agents.proxy.detail.keptForRollback'), { version: view.previousVersion })}</span>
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

  return (
    <div className="agp-detail" data-testid="proxy-detail-panel" data-proxy={item.pluginId} data-state={state}>
      <div className="agp-dh">
        {showBack && <IconButton label={t('agents.detail.back')} icon={<ChevronLeft />} size="sm" data-testid="proxy-detail-back" onClick={onBack} />}
        <span className="agp-tile is-large is-proxy">
          {item.logo ? <AgentLogo proxy={null} logo={item.logo} fallback={name} size={24} /> : <Package aria-hidden />}
        </span>
        <div className="agp-dt">
          <h2 className="agp-title">{fill(t('agents.proxy.detail.title'), { name })}</h2>
          <small>{fill(t('agents.proxy.detail.subtitle'), { name })}</small>
        </div>
        <Chip tone={pill.tone} dot={!pill.busy} icon={pill.busy ? <Spinner /> : undefined} data-testid="proxy-status-pill">
          {t(pill.key)}
        </Chip>
        <span className="agp-spacer" />
        <IconButton label={fill(t('agents.proxy.detail.more'), { name })} icon={<MoreHorizontal />} data-testid="proxy-more"
                    onClick={event => menu(event.currentTarget)} />
      </div>

      <div className="agp-dbody">
        {(state === 'failed' || state === 'update-failed') && (
          <div className="agp-banner tone-danger" role="alert" data-testid="proxy-error">
            <AlertTriangle aria-hidden className="agp-banner-ic" />
            <div className="agp-banner-text">
              <strong>{t(`agents.proxy.error.${slug}.title`)}</strong>
              <span>{slug === 'other' ? (view.errorMessage || t('agents.proxy.error.other.body')) : t(`agents.proxy.error.${slug}.body`)}</span>
              {state === 'update-failed' && view.installedVersion && (
                <span>{fill(t('agents.proxy.detail.stillActive'), { version: view.installedVersion })}</span>
              )}
              {view.errorCode && <span className="agp-mono agp-small">{view.errorCode}</span>}
            </div>
          </div>
        )}
        {state === 'incompatible' && (
          <div className="agp-banner tone-danger" role="alert" data-testid="proxy-incompatible">
            <AlertTriangle aria-hidden className="agp-banner-ic" />
            <div className="agp-banner-text">
              <strong>{t('agents.proxy.banner.incompatible.title')}</strong>
              {view.incompatibleReason && <span>{view.incompatibleReason}</span>}
            </div>
          </div>
        )}

        <Card variant="padded" className="agp-card" aria-busy={running || undefined} data-testid="proxy-card">
          <div className="agp-card-head">
            <strong>{t('agents.proxy.detail.card')}</strong>
            <span className="agp-spacer" />
            {mainButton}
          </div>
          {(state === 'installing' || state === 'updating') && (
            <div className="agp-upd" data-testid="proxy-progress">
              <span>
                {fill(t(state === 'updating' ? 'agents.proxy.detail.updating' : 'agents.proxy.detail.installing'), {
                  latest: view.targetVersion ?? view.latestVersion ?? '',
                  stage: stageLabel(t, view).toLowerCase(),
                })}
              </span>
              <ProxyBar percent={view.stage === 'downloading' ? view.percent : null} label={stageLabel(t, view)} />
              <ProxySteps stage={view.stage} />
              {state === 'updating' && <span className="agp-muted agp-small">{fill(t('agents.proxy.detail.restartNote'), { name })}</span>}
            </div>
          )}
          {state === 'removing' && (
            <div className="agp-upd" data-testid="proxy-removing">
              <StatusWord tone="neutral" busy>{t('agents.proxy.detail.removing')}</StatusWord>
            </div>
          )}
          <dl className="agp-kvs">
            <div className="agp-kv">
              <dt>{t('agents.proxy.detail.version')}</dt>
              <dd data-testid="proxy-version">{versionValue}</dd>
            </div>
            <div className="agp-kv">
              <dt>{t('agents.proxy.detail.verifiedLabel')}</dt>
              <dd>
                {item.installation.bundled
                  ? <StatusWord tone="success">{t('agents.proxy.row.bundled')}</StatusWord>
                  : view.localBuild
                    ? <StatusWord tone="neutral">{t('agents.proxy.row.localBuild')}</StatusWord>
                    : installed && sha
                      ? <StatusWord tone="success">{fill(t('agents.proxy.detail.verified'), { short: sha })}</StatusWord>
                      : <span className="agp-muted">{t('agents.proxy.detail.verifiedOnInstall')}</span>}
              </dd>
            </div>
            {worksWith && (
              <div className="agp-kv">
                <dt>{t('agents.proxy.detail.worksWith')}</dt>
                <dd>{worksWith}</dd>
              </div>
            )}
            {runtimeVersion && (
              <div className="agp-kv">
                <dt>{t('agents.proxy.detail.certifiedRuntime')}</dt>
                <dd>{`${name} ${runtimeVersion}`}</dd>
              </div>
            )}
            {installed && (
              <div className="agp-kv">
                <dt>{t('agents.proxy.detail.launchArgs')}</dt>
                <dd data-testid="proxy-launch-args">{t(view.launchArgs ? 'agents.proxy.detail.launchArgsYes' : 'agents.proxy.detail.launchArgsNo')}</dd>
              </div>
            )}
          </dl>
        </Card>

        {state === 'update' && view.latestVersion && (
          <Card variant="padded" className="agp-card" data-testid="proxy-about">
            <div className="agp-card-head">
              <strong>{fill(t('agents.proxy.detail.about'), { latest: view.latestVersion })}</strong>
              {released && <span className="agp-muted agp-small">{fill(t('agents.proxy.detail.released'), { date: released })}</span>}
            </div>
          </Card>
        )}

        <Card variant="padded" className="agp-card" data-testid="proxy-used-by">
          <div className="agp-card-head"><strong>{t('agents.proxy.detail.usedBy')}</strong></div>
          {users.length === 0 ? (
            <p className="agp-muted agp-small agp-none">{t('agents.proxy.detail.unused')}</p>
          ) : (
            <dl className="agp-kvs">
              {users.map(user => (
                <div className="agp-kv" key={user.agent.id}>
                  <dt>
                    <button type="button" className="agp-link" onClick={() => onOpenAgent(user.agent.id)}>{user.agent.name}</button>
                  </dt>
                  <dd>
                    <StatusWord tone={user.status.tone} busy={user.status.busy}>{user.statusText}</StatusWord>
                    {user.running > 0 && (
                      <span className="agp-muted"> · {fill(t(user.running === 1 ? 'agents.proxy.detail.running.one' : 'agents.proxy.detail.running.many'), { n: user.running })}</span>
                    )}
                  </dd>
                </div>
              ))}
            </dl>
          )}
        </Card>

        <Card variant="padded" className="agp-card" data-testid="proxy-guides">
          <div className="agp-card-head">
            <strong>{t('agents.proxy.detail.guides')}</strong>
            <span className="agp-muted agp-small">{t('agents.proxy.detail.guidesNote')}</span>
          </div>
          <div className="agp-docs">
            {GUIDES.map(key => (
              <button key={key} type="button" className="agp-doc-chip" data-testid={`proxy-guide-${key}`} onClick={() => setGuide(key)}>
                <BookOpen aria-hidden />{t(`agents.proxy.guide.${key}`)}
              </button>
            ))}
          </div>
        </Card>

        {removable && (
          <div className="agp-dz" data-testid="proxy-actions">
            {rollbackOffered && (
              <Button variant="ghost" size="sm" icon={<RotateCcw />} data-testid="proxy-action-rollback" disabled={!canRollback}
                      aria-describedby={busyReason ? `agp-busy-${item.pluginId}` : undefined} onClick={onRollback}>
                {t('agents.proxy.action.rollback')}
              </Button>
            )}
            <Button variant="danger-soft" size="sm" icon={<Trash2 />} data-testid="proxy-action-uninstall" disabled={!canUninstall}
                    aria-describedby={busyReason ? `agp-busy-${item.pluginId}` : undefined} onClick={onUninstall}>
              {t('agents.proxy.action.uninstall')}
            </Button>
            <span className={cx('agp-muted agp-small')} id={`agp-busy-${item.pluginId}`}>{busyReason ?? t('agents.proxy.uninstall.hint')}</span>
          </div>
        )}
      </div>

      <Dialog
        open={guide !== null}
        onClose={() => setGuide(null)}
        title={guide ? `${name} · ${t(`agents.proxy.guide.${guide}`)}` : ''}
        description={t('agents.proxy.detail.guidesNote')}
        size="md"
        className="agp-dialog agp-dialog-md"
        data-testid="proxy-guide-dialog"
      >
        {guide && <CatalogDocBody url={item.documentation[guide]} generation={docGeneration} />}
      </Dialog>
    </div>
  );
}
