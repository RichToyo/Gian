import { AlertTriangle, Download, Info, Lock, RefreshCw, RotateCcw } from 'lucide-react';
import { useT } from '../i18n/index.js';
import { Button, cx } from '../ui/index.js';
import { ProxyBar, ProxySteps, fill, stageLabel } from './ProxyProgress.js';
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
      <div className="agp-banner tone-accent" role="status" aria-busy="true" data-testid="agent-proxy-banner" data-state="installing">
        <Download aria-hidden className="agp-banner-ic" />
        <div className="agp-banner-text">
          <strong>{fill(t('agents.proxy.banner.installing.title'), { name, version: target }).trim()}</strong>
          <span>{detail}</span>
          <span className="agp-banner-bar">
            <ProxyBar large percent={view.stage === 'downloading' ? view.percent : null} label={stageLabel(t, view)} />
          </span>
          <ProxySteps stage={view.stage} />
        </div>
      </div>
    );
  }

  if (state === 'failed' && view) {
    const slug = proxyErrorSlug(view.errorCode);
    return (
      <div className="agp-banner tone-danger" role="alert" data-testid="agent-proxy-banner" data-state="failed">
        <AlertTriangle aria-hidden className="agp-banner-ic" />
        <div className="agp-banner-text">
          <strong>{t(`agents.proxy.error.${slug}.title`)}</strong>
          <span>{slug === 'other' ? (view.errorMessage || t('agents.proxy.error.other.body')) : t(`agents.proxy.error.${slug}.body`)}</span>
          {view.errorCode && <span className="agp-mono agp-small">{view.errorCode}</span>}
        </div>
        <div className="agp-banner-acts">
          <Button variant="primary" icon={<RotateCcw />} data-testid="agent-proxy-retry" onClick={() => onAction('retry')}>
            {t('agents.proxy.action.retry')}
          </Button>
        </div>
      </div>
    );
  }

  if (state === 'incompatible' && view) {
    return (
      <div className="agp-banner tone-danger" role="alert" data-testid="agent-proxy-banner" data-state="incompatible">
        <AlertTriangle aria-hidden className="agp-banner-ic" />
        <div className="agp-banner-text">
          <strong>{t('agents.proxy.banner.incompatible.title')}</strong>
          {view.incompatibleReason && <span>{view.incompatibleReason}</span>}
        </div>
        {canOpenUpdates && (
          <div className="agp-banner-acts">
            <Button variant="primary" icon={<RefreshCw />} data-testid="agent-proxy-gian-updates" onClick={() => onAction('gianUpdates')}>
              {t('agents.proxy.action.gianUpdates')}
            </Button>
          </div>
        )}
      </div>
    );
  }

  if (gate === 'v19' && view) {
    const canUpdate = view.state === 'update';
    return (
      <div className="agp-banner tone-accent" role="status" data-testid="agent-proxy-banner" data-state="noargs">
        <Lock aria-hidden className="agp-banner-ic" />
        <div className="agp-banner-text">
          <strong>{t('agents.proxy.banner.noArgs.title')}</strong>
          <span>
            {fill(t('agents.proxy.banner.noArgs.body'), { name, version: view.installedVersion ?? '' })}
            {canUpdate && view.latestVersion ? ` ${fill(t('agents.proxy.banner.noArgs.update'), { latest: view.latestVersion })}` : ''}
          </span>
        </div>
        {canUpdate && (
          <div className="agp-banner-acts">
            <Button variant="primary" icon={<Download />} data-testid="agent-proxy-update" onClick={() => onAction('update')}>
              {t('agents.proxy.action.updateProxy')}
            </Button>
          </div>
        )}
      </div>
    );
  }

  // P1, removing, and "no catalog item" (catalog error).
  const removing = state === 'removing';
  const size = formatSize(view?.downloadSize);
  const version = view?.latestVersion ?? view?.targetVersion ?? null;
  return (
    <div className={cx('agp-banner tone-accent')} role="status" data-testid="agent-proxy-banner"
         data-state={removing ? 'removing' : 'missing'} aria-busy={removing || undefined}>
      <Info aria-hidden className="agp-banner-ic" />
      <div className="agp-banner-text">
        <strong>{fill(t('agents.proxy.banner.missing.title'), { name })}</strong>
        <span>{removing ? t('agents.proxy.detail.removing') : t('agents.proxy.banner.missing.body')}</span>
        {!removing && (
          <span className="agp-muted agp-small">
            {view && size && version
              ? fill(t('agents.proxy.banner.missing.size'), { name, version, size })
              : t('agents.proxy.banner.sizeUnknown')}
          </span>
        )}
      </div>
      {!removing && (
        <div className="agp-banner-acts">
          <Button variant="primary" icon={<Download />} data-testid="agent-proxy-install" onClick={() => onAction('install')}>
            {t('agents.proxy.action.install')}
          </Button>
        </div>
      )}
    </div>
  );
}
