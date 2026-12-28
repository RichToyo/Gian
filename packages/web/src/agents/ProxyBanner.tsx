import type { ReactNode } from 'react';
import { Download, Lock, RefreshCw, RotateCcw } from 'lucide-react';
import { useT } from '../i18n/index.js';
import { Alert, Button } from '../ui/index.js';
import { ProxyRun, fill, stageLabel } from './ProxyProgress.js';
import { formatProgress, formatSize, proxyErrorSlug, type LaunchGate, type ProxyView } from './proxy-model.js';

/** The banner's one action (§11.2). */
export type ProxyBannerAction = 'install' | 'retry' | 'update' | 'gianUpdates';

/**
 * The Agent detail's Proxy banner (agents-page.md §11.2): P1, P2, P6 (first
 * install), P7, P8 and "Removing…". Nothing while the Proxy is usable.
 * `view` is null when the catalog lists no item for the Agent (catalog
 * `error`): the Agent still needs its Proxy, with an unknown size.
 */
export function ProxyBanner({ view, gate, fallbackName, onAction, canOpenUpdates }: {
  view: ProxyView | null;
  gate: LaunchGate;
  /** The integration name when there is no catalog item. */
  fallbackName: string;
  onAction: (action: ProxyBannerAction) => void;
  canOpenUpdates: boolean;
}) {
  const t = useT();
  const name = view?.name ?? fallbackName;
  const state = view?.state ?? 'not-installed';
  if (gate === null && view) return null;

  if (state === 'installing' && view) {
    const target = view.targetVersion ?? view.latestVersion ?? '';
    const detail = view.stage === 'downloading' || view.stage === null
      ? (() => {
          const done = formatProgress(view.bytesDownloaded, view.totalBytes);
          return done ? fill(t('agents.proxy.banner.installing.downloading'), { done }) : stageLabel(t, view);
        })()
      : t(`agents.proxy.banner.${view.stage}`);
    return (
      <Alert tone="neutral" icon={<Download />} title={fill(t('agents.proxy.banner.installing.title'), { name, version: target }).trim()}
             aria-busy="true" data-testid="agent-proxy-banner" data-state="installing">
        <span>{detail}</span>
        <ProxyRun view={view} />
      </Alert>
    );
  }

  if (state === 'failed' && view) {
    const slug = proxyErrorSlug(view.errorCode);
    return (
      <Alert tone="danger" title={t(`agents.proxy.error.${slug}.title`)} data-testid="agent-proxy-banner" data-state="failed" action={(
        <Button variant="primary" icon={<RotateCcw />} data-testid="agent-proxy-retry" onClick={() => onAction('retry')}>
          {t('agents.proxy.action.retry')}
        </Button>
      )}>
        <ProxyFailure view={view} slug={slug} />
      </Alert>
    );
  }

  if (state === 'incompatible' && view) {
    return (
      <Alert tone="danger" title={t('agents.proxy.banner.incompatible.title')} data-testid="agent-proxy-banner" data-state="incompatible" action={canOpenUpdates && (
        <Button variant="primary" icon={<RefreshCw />} data-testid="agent-proxy-gian-updates" onClick={() => onAction('gianUpdates')}>
          {t('agents.proxy.action.gianUpdates')}
        </Button>
      )}>
        {view.incompatibleReason}
      </Alert>
    );
  }

  if (gate === 'v19' && view) {
    const canUpdate = view.state === 'update';
    return (
      <Alert tone="neutral" icon={<Lock />} title={t('agents.proxy.banner.noArgs.title')} data-testid="agent-proxy-banner" data-state="noargs" action={canUpdate && (
        <Button variant="primary" icon={<Download />} data-testid="agent-proxy-update" onClick={() => onAction('update')}>
          {t('agents.proxy.action.updateProxy')}
        </Button>
      )}>
        {fill(t('agents.proxy.banner.noArgs.body'), { name, version: view.installedVersion ?? '' })}
        {canUpdate && view.latestVersion ? ` ${fill(t('agents.proxy.banner.noArgs.update'), { latest: view.latestVersion })}` : ''}
      </Alert>
    );
  }

  // P1, removing, and "no catalog item" (catalog error).
  const removing = state === 'removing';
  const size = formatSize(view?.downloadSize);
  const version = view?.latestVersion ?? view?.targetVersion ?? null;
  return (
    <Alert
      tone="neutral"
      icon={<Download />}
      title={fill(t('agents.proxy.banner.missing.title'), { name })}
      data-testid="agent-proxy-banner"
      data-state={removing ? 'removing' : 'missing'}
      aria-busy={removing || undefined}
      action={!removing && (
        <Button variant="primary" icon={<Download />} data-testid="agent-proxy-install" onClick={() => onAction('install')}>
          {t('agents.proxy.action.install')}
        </Button>
      )}
    >
      <span>{removing ? t('agents.proxy.detail.removing') : t('agents.proxy.banner.missing.body')}</span>
      {!removing && (
        <p className="agent-quiet">
          {view && size && version
            ? fill(t('agents.proxy.banner.missing.size'), { name, version, size })
            : t('agents.proxy.banner.sizeUnknown')}
        </p>
      )}
    </Alert>
  );
}

/** What went wrong with an integration, under its title. */
export function ProxyFailure({ view, slug, children }: { view: ProxyView; slug: string; children?: ReactNode }) {
  const t = useT();
  return (
    <>
      <span>{slug === 'other' ? (view.errorMessage || t('agents.proxy.error.other.body')) : t(`agents.proxy.error.${slug}.body`)}</span>
      {children}
      {view.errorCode && <p className="mono agent-quiet">{view.errorCode}</p>}
    </>
  );
}
