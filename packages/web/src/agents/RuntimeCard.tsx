import { Download, FolderOpen, RefreshCw } from 'lucide-react';
import type { AgentProbeResult, UserAgentStatus } from '@gian/shared';
import { useT } from '../i18n/index.js';
import { Button, Card, Segmented, cx, type Tone } from '../ui/index.js';
import { StatusWord, fill, stageLabel } from './ProxyProgress.js';
import { cliStatusKind, shortDate, type LaunchGate, type ProxyView } from './proxy-model.js';
import type { AgentLaunchTabProps } from './launch-seam.js';

export type RuntimeKind = 'managed' | 'custom';

export interface RuntimeDraft {
  kind: RuntimeKind;
  path: string;
}

/** The last check of an unsaved custom path (`POST /api/agents/{id}/probe`). */
export interface RuntimeProbe {
  path: string;
  result: AgentProbeResult | null;
  error: string | null;
}

export function savedRuntime(agent: Pick<UserAgentStatus, 'runtime'>): RuntimeDraft {
  return agent.runtime?.kind === 'custom' ? { kind: 'custom', path: agent.runtime.path } : { kind: 'managed', path: '' };
}

export function runtimeDirty(draft: RuntimeDraft, saved: RuntimeDraft): boolean {
  return draft.kind !== saved.kind || (draft.kind === 'custom' && draft.path.trim() !== saved.path);
}

export function absolutePath(path: string): boolean {
  const trimmed = path.trim();
  return trimmed.startsWith('/') || trimmed.startsWith('~/');
}

type RuntimeAction = 'use-anyway' | 'switch-managed' | 'look-on-path' | 'cancel' | 'check-again' | null;

/** One V-state of §5 for the Runtime card: dot tone, words, one action, and whether it blocks Save. */
export interface RuntimeLine {
  state: string;
  tone: Tone;
  text: string;
  busy?: boolean;
  action: RuntimeAction;
  /** V3–V6 on an unsaved path block Save (§5). */
  blocks: boolean;
}

interface LineInput {
  agent: UserAgentStatus;
  proxy: ProxyView | null;
  gate: LaunchGate;
  draft: RuntimeDraft;
  saved: RuntimeDraft;
  probe: RuntimeProbe | null;
  probing: boolean;
  checking: boolean;
}

function probeLine(t: (key: string) => string, probe: RuntimeProbe): RuntimeLine {
  const line = (state: string, tone: Tone, text: string, action: RuntimeAction, blocks: boolean): RuntimeLine => ({ state, tone, text, action, blocks });
  if (!probe.result) return line('v7', 'warning', probe.error || t('agents.launch.v7'), 'check-again', false);
  const binary = probe.result.binary;
  const version = binary.version ?? '';
  switch (binary.code) {
    case 'NOT_FOUND': return line('v4', 'danger', t('agents.launch.v4'), 'look-on-path', true);
    case 'PATH_NOT_ABSOLUTE': return line('v4', 'danger', t('agents.launch.runtime.relative'), null, true);
    case 'IS_DIRECTORY':
    case 'NOT_EXECUTABLE': return line('v5', 'danger', t('agents.launch.v5'), null, true);
    case 'VERSION_TIMEOUT': return line('v7', 'warning', t('agents.launch.runtime.timeout'), 'check-again', false);
    case 'VERSION_FAILED':
    case 'VERSION_UNPARSEABLE': return line('v7', 'warning', t('agents.launch.v7'), 'check-again', false);
    default:
      if (binary.code !== 'OK' && !binary.ok) return line('issue', 'danger', binary.message || t('agents.launch.v5'), null, true);
      break;
  }
  if (binary.verification === 'incompatible') return line('v3', 'danger', fill(t('agents.launch.v3'), { version }), 'switch-managed', true);
  if (binary.verification === 'verified') return line('v1', 'success', fill(t('agents.launch.v1'), { version }), null, false);
  return line('v2', 'warning', fill(t('agents.launch.v2'), { version }), 'use-anyway', false);
}

/** The Runtime card's state line (§5 V1–V7, §11.2 V16–V18 first). */
export function runtimeLine(t: (key: string) => string, input: LineInput): RuntimeLine {
  const { agent, proxy, gate, draft, saved, probe, probing, checking } = input;
  if (gate === 'v16') return { state: 'v16', tone: 'neutral', text: t('agents.proxy.v16'), action: null, blocks: false };
  if (gate === 'v17') return { state: 'v17', tone: 'danger', text: t('agents.proxy.v17'), action: null, blocks: false };
  if (gate === 'v18') {
    return {
      state: 'v18', tone: 'accent', busy: true, action: null, blocks: false,
      text: `${t('agents.proxy.v18')}${proxy?.stage ? ` (${stageLabel(t, proxy).toLowerCase()})` : ''}`,
    };
  }
  const dirty = runtimeDirty(draft, saved);
  if (probing || checking) return { state: 'v6', tone: 'neutral', busy: true, text: t('agents.launch.v6'), action: probing ? 'cancel' : null, blocks: dirty };
  if (draft.kind === 'custom' && dirty) {
    if (!absolutePath(draft.path)) {
      return { state: 'v4', tone: 'danger', text: t('agents.launch.runtime.relative'), action: null, blocks: true };
    }
    if (!probe || probe.path !== draft.path.trim()) {
      return { state: 'unchecked', tone: 'neutral', text: t('agents.launch.unchecked'), action: null, blocks: false };
    }
    return probeLine(t, probe);
  }
  if (draft.kind === 'managed' && dirty) {
    // Switching back to Managed: the managed runtime's own facts.
    const version = agent.runtimeProfile?.version ?? '';
    return { state: 'v1', tone: 'success', text: fill(t('agents.launch.v1Managed'), { version }).replace(' ·  ·', ' ·'), action: null, blocks: false };
  }
  const version = agent.cli.version ?? agent.runtimeProfile?.version ?? '';
  switch (cliStatusKind(agent)) {
    case 'runtime-incompatible':
      return { state: 'v3', tone: 'danger', text: fill(t('agents.launch.v3'), { version }), action: saved.kind === 'custom' ? 'switch-managed' : null, blocks: false };
    case 'runtime-missing':
      return { state: 'v4', tone: 'danger', text: t(saved.kind === 'custom' ? 'agents.launch.v4' : 'agents.launch.managedMissing'), action: saved.kind === 'custom' ? 'look-on-path' : null, blocks: false };
    case 'runtime-not-executable':
      return { state: 'v5', tone: 'danger', text: t('agents.launch.v5'), action: null, blocks: false };
    case 'runtime-check-failed':
      return { state: 'v7', tone: 'warning', text: agent.cli.readinessIssue?.message ?? t('agents.launch.v7'), action: 'check-again', blocks: false };
    case 'needs-setup':
      return { state: 'issue', tone: 'danger', text: agent.cli.readinessIssue?.message ?? agent.cli.error ?? t('agents.status.needsSetup'), action: null, blocks: false };
    case 'runtime-unverified':
      return { state: 'v2', tone: 'warning', text: fill(t('agents.launch.v2'), { version }), action: saved.kind === 'custom' ? 'switch-managed' : 'use-anyway', blocks: false };
    default:
      return {
        state: 'v1', tone: 'success', action: null, blocks: false,
        text: fill(t(saved.kind === 'managed' ? 'agents.launch.v1Managed' : 'agents.launch.v1'), { version }),
      };
  }
}

export interface RuntimeCardProps extends Pick<AgentLaunchTabProps, 'agent' | 'proxy' | 'item' | 'gate' | 'onUpdateProxy' | 'onCheckForUpdate' | 'onInstallRuntime'> {
  draft: RuntimeDraft;
  saved: RuntimeDraft;
  line: RuntimeLine;
  /** V2 "Use anyway" was chosen for this path. */
  acknowledged: boolean;
  /** When Gian installed the managed runtime (RFC 3339, `runtimeInstalledAt`); null keeps "Installed by Gian". */
  installedAt?: string | null;
  busy: boolean;
  probing: boolean;
  onDraft: (next: RuntimeDraft) => void;
  onCheck: () => void;
  onCancelCheck: () => void;
  onPick: () => void;
  onLookOnPath: () => void;
  onUseAnyway: () => void;
}

/**
 * The Runtime card (§4.1): Managed (read-only path and facts, Check for
 * update) or Custom (path, Choose…, Check). The state line follows §5 with at
 * most one action; Save lives in the Launch tab's sticky bar.
 */
export function RuntimeCard({
  agent, proxy, item, gate, draft, saved, line, acknowledged, installedAt = null, busy, probing,
  onDraft, onCheck, onCancelCheck, onPick, onLookOnPath, onUseAnyway, onUpdateProxy, onCheckForUpdate, onInstallRuntime,
}: RuntimeCardProps) {
  const t = useT();
  const dirty = runtimeDirty(draft, saved);
  const proxyGated = gate === 'v16' || gate === 'v17' || gate === 'v18';
  const installedOn = saved.kind === 'managed' ? shortDate(installedAt) : null;
  const managedPath = agent.cli.path ?? agent.runtimeProfile?.path ?? null;
  const showInstallRuntime = !proxyGated && draft.kind === 'managed' && saved.kind === 'managed'
    && agent.cli.state === 'missing' && onInstallRuntime && item?.availableActions.includes('install_runtime');
  const action = line.action === 'use-anyway' && acknowledged ? null : line.action;

  function actionButton() {
    switch (action) {
      case 'use-anyway':
        return <Button variant="ghost" size="sm" data-testid="agent-runtime-use-anyway" onClick={onUseAnyway}>{t('agents.launch.runtime.useAnyway')}</Button>;
      case 'switch-managed':
        return <Button variant="ghost" size="sm" data-testid="agent-runtime-switch-managed" onClick={() => onDraft({ kind: 'managed', path: draft.path })}>{t('agents.launch.runtime.switchManaged')}</Button>;
      case 'look-on-path':
        return <Button variant="ghost" size="sm" data-testid="agent-runtime-look-on-path" disabled={busy || probing} onClick={onLookOnPath}>{t('agents.launch.runtime.lookOnPath')}</Button>;
      case 'cancel':
        return <Button variant="ghost" size="sm" data-testid="agent-runtime-cancel-check" onClick={onCancelCheck}>{t('agents.launch.runtime.cancel')}</Button>;
      case 'check-again':
        return <Button variant="ghost" size="sm" data-testid="agent-runtime-check-again" disabled={busy || probing} onClick={onCheck}>{t('agents.launch.runtime.checkAgain')}</Button>;
      default:
        break;
    }
    if (showInstallRuntime) {
      return (
        <Button variant="primary" size="sm" icon={<Download />} data-testid="agent-install-runtime" onClick={onInstallRuntime}>
          {t('agents.launch.installRuntime')}
        </Button>
      );
    }
    if (draft.kind === 'managed' && !dirty && !proxyGated && proxy && !proxy.localBuild && proxy.state !== 'update' && proxy.state !== 'updating') {
      return (
        <Button variant="ghost" size="sm" icon={<RefreshCw />} data-testid="agent-check-update" onClick={onCheckForUpdate}>
          {t('agents.launch.checkUpdate')}
        </Button>
      );
    }
    return null;
  }

  return (
    <Card variant="padded" className="agp-card agl-card" data-testid="agent-runtime-card" data-state={line.state}>
      <div className="agp-card-head">
        <strong>{t('agents.launch.runtime')}</strong>
        <Segmented
          size="sm"
          label={t('agents.launch.runtime')}
          value={draft.kind}
          onValueChange={kind => onDraft({ kind, path: kind === 'custom' && !draft.path ? saved.path : draft.path })}
          options={[
            { value: 'managed', label: t('agents.launch.managed') },
            { value: 'custom', label: t('agents.launch.custom') },
          ]}
          testIdPrefix="agent-runtime-kind"
        />
      </div>
      {draft.kind === 'managed' ? (
        <div className="agp-rt">
          <span className="agp-mono" data-testid="agent-runtime-path">{managedPath ?? t('agents.launch.managedNotInstalled')}</span>
        </div>
      ) : (
        <div className="agp-rtedit">
          <input
            className={cx('agp-input agp-mono', line.tone === 'danger' && dirty && 'is-invalid')}
            aria-label={t('agents.launch.customPath')}
            data-testid="agent-runtime-input"
            value={draft.path}
            spellCheck={false}
            autoComplete="off"
            placeholder="/absolute/path/to/cli"
            readOnly={probing}
            aria-invalid={line.blocks && dirty ? true : undefined}
            onChange={event => onDraft({ kind: 'custom', path: event.target.value })}
            onBlur={() => { if (dirty && absolutePath(draft.path)) onCheck(); }}
          />
          <Button variant="secondary" icon={<FolderOpen />} disabled={busy || probing} data-testid="agent-runtime-choose" onClick={onPick}>
            {t('agents.launch.choose')}
          </Button>
          <Button variant="secondary" disabled={busy || probing || (dirty && !absolutePath(draft.path))} data-testid="agent-recheck-runtime" onClick={onCheck}>
            {t('agents.launch.check')}
          </Button>
        </div>
      )}
      <div className="agp-vline">
        <StatusWord tone={line.tone} busy={line.busy} data-testid={`agent-runtime-${line.state}`}>{line.text}</StatusWord>
        {draft.kind === 'managed' && !proxyGated && !dirty && agent.cli.version && (
          <span className="agp-muted agp-small" data-testid="agent-runtime-installed">
            {installedOn ? fill(t('agents.launch.runtime.installedOn'), { date: installedOn }) : t('agents.launch.managedSource')}
          </span>
        )}
        <span className="agp-spacer" />
        {actionButton()}
      </div>
      {proxy?.state === 'update' && proxy.latestVersion && gate !== 'v19' && (
        <p className="agp-update-line" data-testid="agent-proxy-update-line">
          <span>{fill(t('agents.proxy.runtime.updateLine'), { latest: proxy.latestVersion })}</span>
          <button type="button" className="agp-link" onClick={onUpdateProxy}>{t('agents.proxy.runtime.update')}</button>
        </p>
      )}
    </Card>
  );
}
