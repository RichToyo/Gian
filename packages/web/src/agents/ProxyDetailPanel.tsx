import { useEffect, useState, type ReactNode } from 'react';
import { ChevronLeft, ChevronRight, Copy, RefreshCw, X } from 'lucide-react';
import { ICON_SIZE_SMALL } from '@gian/chat-ui';
import type { ManagedRuntimeStatus, ProxyCatalogItem, UserAgentStatus } from '@gian/shared';
import { releaseDayLabel } from '@gian/shared';
import { loadCatalogDocument } from '../api.js';
import { useT } from '../i18n/index.js';
import { AgentLogo } from '../components/AgentLogo.js';
import { CatalogMarkdown } from './CatalogMarkdown.js';
import { CatalogBadgeList } from './badges.js';
import {
  catalogInstallationStatus,
  compatibilityMessage,
  integrationFacts,
  integrationMainAction,
  integrationVersionText,
  type AgentSignInState,
} from './catalog-model.js';
import {
  IntegrationInstallTerminal,
  installTerminalLines,
  type IntegrationInstallTerminalState,
} from './IntegrationInstallTerminal.js';
import { groupReleaseNotes, parseReleaseHistory } from './release-notes.js';

const docCache = new Map<string, Promise<string | null>>();

export function loadCatalogDoc(url: string, generation: number | null): Promise<string | null> {
  const key = `${generation ?? 'none'}:${url}`;
  let cached = docCache.get(key);
  if (!cached) {
    cached = loadCatalogDocument(url).catch(error => {
      docCache.delete(key);
      throw error;
    });
    docCache.set(key, cached);
  }
  return cached;
}

export function __resetCatalogDocCache(): void {
  docCache.clear();
}

type DocState =
  | { state: 'loading' }
  | { state: 'ready'; text: string }
  | { state: 'missing' }
  | { state: 'error' };

function useCatalogDoc(url: string, generation: number | null): DocState {
  const key = `${generation ?? 'none'}:${url}`;
  const [doc, setDoc] = useState<{ key: string; value: DocState }>({ key, value: { state: 'loading' } });
  useEffect(() => {
    let alive = true;
    setDoc({ key, value: { state: 'loading' } });
    loadCatalogDoc(url, generation)
      .then(text => { if (alive) setDoc({ key, value: text === null ? { state: 'missing' } : { state: 'ready', text } }); })
      .catch(() => { if (alive) setDoc({ key, value: { state: 'error' } }); });
    return () => { alive = false; };
  }, [url, generation, key]);
  return doc.key === key ? doc.value : { state: 'loading' };
}

function DocStatus({ doc }: { doc: Exclude<DocState, { state: 'ready' }> }) {
  const t = useT();
  if (doc.state === 'loading') return <p className="s2-help">{t('agents.proxy.doc.loading')}</p>;
  if (doc.state === 'missing') return <p className="s2-help">{t('agents.proxy.doc.missing')}</p>;
  return <p className="s2-help">{t('agents.proxy.doc.error')}</p>;
}

function DocBody({ url, generation }: { url: string; generation: number | null }) {
  const doc = useCatalogDoc(url, generation);
  if (doc.state !== 'ready') return <DocStatus doc={doc} />;
  return <CatalogMarkdown source={doc.text} />;
}

/** The signed history, grouped by CLI version and day: what each update
 *  brought, without the Proxy version or distribution coordinates. */
function WhatsNew({ url, generation, name }: { url: string; generation: number | null; name: string }) {
  const t = useT();
  const doc = useCatalogDoc(url, generation);
  if (doc.state !== 'ready') return <DocStatus doc={doc} />;
  const groups = groupReleaseNotes(parseReleaseHistory(doc.text));
  if (groups.length === 0) return <p className="s2-help">{t('agents.whatsNew.empty')}</p>;
  return (
    <div className="whats-new" data-testid="whats-new">
      {groups.map(group => (
        <section key={group.notes[0]!.proxyVersion} className="whats-new-group">
          <h4 className="whats-new-cli">
            {group.cliVersion
              ? t('agents.version.cli').replace('{name}', name).replace('{version}', group.cliVersion)
              : t('agents.whatsNew.cliUnknown')}
          </h4>
          {group.notes.map(note => {
            const day = releaseDayLabel(note.publishedAt);
            return (
              <div key={note.proxyVersion} className="whats-new-note">
                <div className="whats-new-day">
                  {day ? t('agents.whatsNew.updated').replace('{day}', day) : t('agents.whatsNew.dayUnknown')}
                </div>
                {note.body
                  ? <CatalogMarkdown source={note.body} />
                  : <p className="s2-help">{t('agents.whatsNew.noNotes')}</p>}
              </div>
            );
          })}
        </section>
      ))}
    </div>
  );
}

/** A collapsed part of the Integration: its body renders (and loads its
 *  documents) only while open. */
function Disclosure({ title, hint, open, onToggle, testId, children, nested = false }: {
  title: string;
  hint?: string | null;
  open: boolean;
  onToggle: () => void;
  testId: string;
  children: ReactNode;
  nested?: boolean;
}) {
  return (
    <section className={`integration-section${open ? ' open' : ''}${nested ? ' nested' : ''}`} data-testid={testId}>
      <button type="button" className="integration-section-toggle" aria-expanded={open}
              data-testid={`${testId}-toggle`} onClick={onToggle}>
        <ChevronRight className="integration-section-chevron" size={ICON_SIZE_SMALL} aria-hidden />
        <span className="integration-section-title">{title}</span>
        {hint && <span className="integration-section-hint">{hint}</span>}
      </button>
      {open && <div className="integration-section-body">{children}</div>}
    </section>
  );
}

/** One Agent that runs on this Integration, with its sign-in as far as Gian
 *  knows it. `onSignIn` is present when Gian can open its login terminal. */
export interface IntegrationAgentSignIn {
  agentId: string;
  name: string;
  state: AgentSignInState;
  onSignIn?: () => void;
}

type SectionKey = 'news' | 'guide' | 'details' | 'history';
const CLOSED: Record<SectionKey, boolean> = { news: false, guide: false, details: false, history: false };

/**
 * One Integration (Proxy + CLI). Up front only what a person needs: its
 * status, the one main action, its version (CLI version and the day it was
 * updated) and whether its Agents are signed in. What's new, the guide and
 * the technical facts (paths, Proxy version, install log, Roll back,
 * Uninstall) are collapsed below.
 */
export function ProxyDetailPanel({
  item,
  runtime,
  developmentFallback,
  docGeneration,
  docSourceId,
  showBack,
  inRow = false,
  busy,
  errorNotice,
  signIns = [],
  onAction,
  onRefresh,
  onUninstall,
  installTerminal,
  onInstallTerminalHide,
  onInstallTerminalShow,
  onClose,
}: {
  item: ProxyCatalogItem;
  runtime: ManagedRuntimeStatus | null;
  developmentFallback?: UserAgentStatus;
  docGeneration: number | null;
  docSourceId: string | null;
  showBack: boolean;
  /** Shown inside its list row (Settings › Agents), which already carries
   *  the status badge. */
  inRow?: boolean;
  busy: boolean;
  errorNotice?: React.ReactNode;
  signIns?: IntegrationAgentSignIn[];
  onAction: (action: 'install_runtime' | 'install_proxy' | 'update_proxy' | 'rollback_proxy') => void;
  onRefresh: () => void;
  onUninstall: () => void;
  installTerminal?: IntegrationInstallTerminalState;
  onInstallTerminalHide?: () => void;
  onInstallTerminalShow?: () => void;
  onClose: () => void;
}) {
  const t = useT();
  const [open, setOpen] = useState(CLOSED);
  useEffect(() => { setOpen(CLOSED); }, [item.pluginId]);
  const toggle = (key: SectionKey) => setOpen(current => ({ ...current, [key]: !current[key] }));
  // A failed or unclear installation opens Details, where its full log is.
  const needsLog = installTerminal?.status === 'failed' || installTerminal?.status === 'unknown';
  useEffect(() => {
    if (needsLog) setOpen(current => ({ ...current, details: true }));
  }, [needsLog]);

  const facts = integrationFacts(item, runtime, developmentFallback, docSourceId);
  const cliFallback = facts.cliPath || item.runtime.state === 'ready'
    ? t('custom.status.unknown') : t('agents.runtime.notInstalled');
  const compat = compatibilityMessage(item);
  const installed = catalogInstallationStatus(item) !== 'not-installed';
  const signInNeeded = signIns.find(entry => entry.state === 'needs-sign-in' && entry.onSignIn);
  const main = integrationMainAction(item, signInNeeded?.agentId ?? null);
  const name = item.displayName;
  const currentVersion = installed
    ? integrationVersionText(t, name, facts.cliVersion, item.installation.installedReleasedAt)
    : null;
  const latestVersion = integrationVersionText(
    t, name, item.installation.latestRuntimeVersion, item.installation.latestReleasedAt,
  );
  const latestDay = releaseDayLabel(item.installation.latestReleasedAt);
  const sourceDevelopment = docSourceId === 'giandev' && item.installation.source === 'giandev';
  const canUninstall = !sourceDevelopment && item.installation.state !== 'not_installed' && installed;
  const canRollback = item.availableActions.includes('rollback_proxy');
  // Official Catalog 1.8 introduced history in the v1 overview slot. Older
  // cached generations still contain a product overview, not a release log.
  const hasVersionHistory = docSourceId === 'gian-official' && (docGeneration ?? 0) >= 8;
  const progress = installTerminal ? installTerminalLines(installTerminal, t).at(-1) ?? null : null;

  function runMain(): void {
    if (!main) return;
    if (main.kind === 'sign-in') signIns.find(entry => entry.agentId === main.agentId)?.onSignIn?.();
    else onAction(main.action);
  }
  const mainLabel = !main ? null
    : main.kind === 'install' ? t('agents.catalog.action.install')
      : main.kind === 'repair' ? t('agents.catalog.action.repair')
        : main.kind === 'update' ? t('agents.catalog.action.update')
          : t('agents.catalog.action.signIn');
  const mainTestId = !main ? undefined
    : main.kind === 'install'
      ? (main.action === 'install_runtime' ? 'proxy-action-install-runtime' : 'proxy-action-install')
      : `proxy-action-${main.kind}`;

  return (
    <>
      <div className="p2-head">
        {showBack && (
          <button type="button" className="btn icon ghost" aria-label={t('agents.detail.back')}
                  onClick={onClose}>
            <ChevronLeft aria-hidden />
          </button>
        )}
        <AgentLogo proxy={null} logo={item.logo} fallback={item.displayName} size={28} />
        <span className="p2-title ellip" title={item.displayName}>{item.displayName}</span>
        <span className="spacer" />
        <button type="button" className="btn icon ghost" disabled={busy}
                data-testid="proxy-action-refresh"
                aria-label={t('agents.catalog.refresh')}
                title={t('agents.catalog.refresh')}
                onClick={onRefresh}>
          {busy ? <span className="spinner" aria-hidden="true" /> : <RefreshCw aria-hidden />}
        </button>
        <button type="button" className="btn icon ghost" aria-label={t('agents.detail.close')}
                onClick={onClose}>
          <X aria-hidden />
        </button>
      </div>

      <div className="p2-body integration-body">
        {errorNotice}
        {compat && (
          <div className="notice warn" role="status">
            <span><b>{t(compat.key)}</b>{compat.reason ? ` · ${compat.reason}` : ''}</span>
          </div>
        )}

        <div className="integration-summary" data-testid="integration-summary">
          <dl className="integration-facts">
            {(!inRow || facts.developmentSource) && (
              <>
                <dt>{t('agents.integration.status')}</dt>
                <dd className="integration-status">
                  {!inRow && <CatalogBadgeList item={item} />}
                  {facts.developmentSource && <span className="st muted">{t('agents.runtime.developmentSource')}</span>}
                </dd>
              </>
            )}
            {installed ? (
              <>
                <dt>{t('agents.integration.version')}</dt>
                <dd data-testid="integration-version">{currentVersion ?? '—'}</dd>
              </>
            ) : latestVersion && (
              <>
                <dt>{t('agents.integration.available')}</dt>
                <dd data-testid="integration-version">{latestVersion}</dd>
              </>
            )}
            {main?.kind === 'update' && latestVersion && (
              <>
                <dt>{t('agents.integration.newVersion')}</dt>
                <dd data-testid="integration-update">{latestVersion}</dd>
              </>
            )}
            {installed && (
              <>
                <dt>{t('agents.integration.signIn')}</dt>
                <dd data-testid="integration-sign-in">
                  {signIns.length === 0 ? (
                    <span className="integration-muted">{t('agents.integration.signIn.noAgents')}</span>
                  ) : (
                    <ul className="integration-sign-ins">
                      {signIns.map(entry => (
                        <li key={entry.agentId} data-testid={`integration-sign-in-${entry.agentId}`}
                            data-state={entry.state}>
                          <span className="integration-agent-name">{entry.name}</span>
                          {entry.state !== 'unknown' && (
                            <span className={`st ${entry.state === 'signed-in' ? 'ok'
                              : entry.state === 'needs-sign-in' ? 'run' : 'muted'}`}>
                              <span className="st-dot" />
                              {t(`agents.integration.signIn.${entry.state}`)}
                            </span>
                          )}
                          {entry.onSignIn && (entry.state === 'needs-sign-in' || entry.state === 'unknown')
                            && !(main?.kind === 'sign-in' && main.agentId === entry.agentId) && (
                            <button type="button" className="btn xs ghost" disabled={busy}
                                    data-testid={`integration-sign-in-open-${entry.agentId}`}
                                    onClick={entry.onSignIn}>
                              {t('agents.catalog.action.signIn')}
                            </button>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}
                </dd>
              </>
            )}
          </dl>
          {main && (
            <div className="integration-main-action">
              <button type="button" className="btn sm primary" disabled={busy}
                      data-testid={mainTestId} onClick={runMain}>
                {mainLabel}
              </button>
            </div>
          )}
          {installTerminal && progress && (
            <p className="integration-progress" data-testid="integration-progress"
               data-status={installTerminal.status} role="status">
              {progress}
            </p>
          )}
        </div>

        <Disclosure title={t('agents.integration.whatsNew')}
                    hint={latestDay ? t('agents.whatsNew.updated').replace('{day}', latestDay) : null}
                    open={open.news} onToggle={() => toggle('news')} testId="integration-whats-new">
          {hasVersionHistory
            ? <WhatsNew url={item.documentation.overview} generation={docGeneration} name={name} />
            : <p className="s2-help">{t('agents.proxy.changelogPending')}</p>}
        </Disclosure>

        <Disclosure title={t('agents.integration.guide')} open={open.guide}
                    onToggle={() => toggle('guide')} testId="integration-guide">
          <div className="proxy-doc-part">
            <DocBody url={item.documentation.setup} generation={docGeneration} />
          </div>
          <div className="proxy-doc-part">
            <DocBody url={item.documentation.usage} generation={docGeneration} />
          </div>
          <div className="proxy-doc-part">
            <DocBody url={item.documentation.troubleshooting} generation={docGeneration} />
          </div>
        </Disclosure>

        <Disclosure title={t('agents.integration.details')} open={open.details}
                    onToggle={() => toggle('details')} testId="integration-details">
          <dl className="kv-grid integration-detail-grid">
            <dt>{t('agents.integration.cliPath')}</dt>
            <dd className="integration-path">
              <span className="cli-path-val" data-testid="integration-detail-cli-path" title={facts.cliPath ?? ''}>
                {facts.cliPath || cliFallback}
              </span>
              {facts.cliPath && (
                <button type="button" className="btn icon ghost compact"
                        title={t('common.copy')} aria-label={t('common.copy')}
                        onClick={() => { void navigator.clipboard?.writeText(facts.cliPath!); }}>
                  <Copy size={ICON_SIZE_SMALL} aria-hidden />
                </button>
              )}
            </dd>
            <dt>{t('agents.integration.cliVersion')}</dt>
            <dd><span className="mono" data-testid="integration-detail-cli-version">
              {facts.cliVersion?.trim() || cliFallback}
            </span></dd>
            <dt>{t(facts.developmentSource ? 'agents.runtime.developmentVersion' : 'agents.integration.proxyVersion')}</dt>
            <dd><span className="mono" data-testid="integration-detail-proxy-version">
              {facts.proxyVersion ?? t('agents.proxy.versions.none')}
            </span></dd>
            <dt>{t('agents.integration.latestProxyVersion')}</dt>
            <dd><span className="mono" data-testid="integration-detail-latest-version">
              {item.installation.latestVersion ?? '—'}
            </span></dd>
            <dt>{t('agents.proxy.versions.source')}</dt>
            <dd>{facts.developmentSource ? t('agents.runtime.developmentSource') : item.installation.source ?? '—'}</dd>
          </dl>
          {installTerminal && (
            <IntegrationInstallTerminal
              terminal={installTerminal}
              onHide={() => onInstallTerminalHide?.()}
              onShow={() => onInstallTerminalShow?.()}
            />
          )}
          <Disclosure title={t('agents.integration.history')} open={open.history} nested
                      onToggle={() => toggle('history')} testId="integration-history">
            {hasVersionHistory
              ? <DocBody url={item.documentation.overview} generation={docGeneration} />
              : <p className="s2-help">{t('agents.proxy.changelogPending')}</p>}
          </Disclosure>
          {(canRollback || canUninstall) && (
            <div className="integration-secondary-actions" data-testid="proxy-actions">
              {canRollback && (
                <button type="button" className="btn xs ghost" disabled={busy}
                        data-testid="proxy-action-rollback" onClick={() => onAction('rollback_proxy')}>
                  {t('agents.catalog.action.rollback')}
                </button>
              )}
              {canUninstall && (
                <button type="button" className="btn xs danger-ghost" disabled={busy}
                        data-testid="proxy-action-uninstall" onClick={onUninstall}>
                  {t('agents.catalog.action.uninstall')}
                </button>
              )}
            </div>
          )}
        </Disclosure>
      </div>
    </>
  );
}
