import type { ReactNode } from 'react';
import { Download, FolderOpen, RefreshCw } from 'lucide-react';
import type { AgentProbeResult, UserAgentStatus } from '@gian/shared';
import { useT } from '../i18n/index.js';
import { Button, Input, Row, Section, Segmented, Status, type StatusState } from '../ui/index.js';
import { fill, stageLabel } from './ProxyProgress.js';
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
  look: StatusState;
  text: string;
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
  const line = (state: string, look: StatusState, text: string, action: RuntimeAction, blocks: boolean): RuntimeLine => ({ state, look, text, action, blocks });
  if (!probe.result) return line('v7', 'setup', probe.error || t('agents.launch.v7'), 'check-again', false);
  const binary = probe.result.binary;
  const version = binary.version ?? '';
  switch (binary.code) {
    case 'NOT_FOUND': return line('v4', 'failed', t('agents.launch.v4'), 'look-on-path', true);
    case 'PATH_NOT_ABSOLUTE': return line('v4', 'failed', t('agents.launch.runtime.relative'), null, true);
    case 'IS_DIRECTORY':
    case 'NOT_EXECUTABLE': return line('v5', 'failed', t('agents.launch.v5'), null, true);
    case 'VERSION_TIMEOUT': return line('v7', 'setup', t('agents.launch.runtime.timeout'), 'check-again', false);
    case 'VERSION_FAILED':
    case 'VERSION_UNPARSEABLE': return line('v7', 'setup', t('agents.launch.v7'), 'check-again', false);
    default:
      if (binary.code !== 'OK' && !binary.ok) return line('issue', 'failed', binary.message || t('agents.launch.v5'), null, true);
      break;
  }
  if (binary.verification === 'incompatible') return line('v3', 'failed', fill(t('agents.launch.v3'), { version }), 'switch-managed', true);
  if (binary.verification === 'verified') return line('v1', 'ready', fill(t('agents.launch.v1'), { version }), null, false);
  return line('v2', 'setup', fill(t('agents.launch.v2'), { version }), 'use-anyway', false);
}

/** The Runtime card's state line (§5 V1–V7, §11.2 V16–V18 first). */
export function runtimeLine(t: (key: string) => string, input: LineInput): RuntimeLine {
  const { agent, proxy, gate, draft, saved, probe, probing, checking } = input;
  if (gate === 'v16') return { state: 'v16', look: 'off', text: t('agents.proxy.v16'), action: null, blocks: false };
  if (gate === 'v17') return { state: 'v17', look: 'failed', text: t('agents.proxy.v17'), action: null, blocks: false };
  if (gate === 'v18') {
    return {
      state: 'v18', look: 'busy', action: null, blocks: false,
      text: `${t('agents.proxy.v18')}${proxy?.stage ? ` (${stageLabel(t, proxy).toLowerCase()})` : ''}`,
    };
  }
  const dirty = runtimeDirty(draft, saved);
  if (probing || checking) return { state: 'v6', look: 'busy', text: t('agents.launch.v6'), action: probing ? 'cancel' : null, blocks: dirty };
  if (draft.kind === 'custom' && dirty) {
    if (!absolutePath(draft.path)) {
      return { state: 'v4', look: 'failed', text: t('agents.launch.runtime.relative'), action: null, blocks: true };
    }
    if (!probe || probe.path !== draft.path.trim()) {
      return { state: 'unchecked', look: 'off', text: t('agents.launch.unchecked'), action: null, blocks: false };
    }
    return probeLine(t, probe);
  }
  if (draft.kind === 'managed' && dirty) {
    // Switching back to Managed: the managed runtime's own facts.
    const version = agent.runtimeProfile?.version ?? '';
    return { state: 'v1', look: 'ready', text: fill(t('agents.launch.v1Managed'), { version }).replace(' ·  ·', ' ·'), action: null, blocks: false };
  }
  const version = agent.cli.version ?? agent.runtimeProfile?.version ?? '';
  switch (cliStatusKind(agent)) {
    case 'runtime-incompatible':
      return { state: 'v3', look: 'failed', text: fill(t('agents.launch.v3'), { version }), action: saved.kind === 'custom' ? 'switch-managed' : null, blocks: false };
    case 'runtime-missing':
      return { state: 'v4', look: 'failed', text: t(saved.kind === 'custom' ? 'agents.launch.v4' : 'agents.launch.managedMissing'), action: saved.kind === 'custom' ? 'look-on-path' : null, blocks: false };
    case 'runtime-not-executable':
      return { state: 'v5', look: 'failed', text: t('agents.launch.v5'), action: null, blocks: false };
    case 'runtime-check-failed':
      return { state: 'v7', look: 'setup', text: agent.cli.readinessIssue?.message ?? t('agents.launch.v7'), action: 'check-again', blocks: false };
    case 'needs-setup':
      return { state: 'issue', look: 'failed', text: agent.cli.readinessIssue?.message ?? agent.cli.error ?? t('agents.status.needsSetup'), action: null, blocks: false };
    case 'runtime-unverified':
      return { state: 'v2', look: 'setup', text: fill(t('agents.launch.v2'), { version }), action: saved.kind === 'custom' ? 'switch-managed' : 'use-anyway', blocks: false };
    default:
      return {
        state: 'v1', look: 'ready', action: null, blocks: false,
        text: fill(t(saved.kind === 'managed' ? 'agents.launch.v1Managed' : 'agents.launch.v1'), { version }),
      };
  }
}

/**
 * Which runtime an Agent starts (§4.1), as the first section of Launch: Gian's
 * own (where it is), or a file of the user's (the field, Choose…, Check); under
 * it what was found there, with at most one thing to do about it.
 */
export function RuntimeSection({ state, kind, onKind, managedPath, path, onPath, onPathDone, invalid, busy, probing, canCheck, onPick, onCheck, found, note, action, proxy, onUpdateProxy }: {
  state?: string;
  kind: RuntimeKind;
  onKind: (kind: RuntimeKind) => void;
  managedPath: string | null;
  path: string;
  onPath: (path: string) => void;
  /** The field was left. */
  onPathDone: () => void;
  invalid: boolean;
  busy: boolean;
  probing: boolean;
  canCheck: boolean;
  onPick: () => void;
  onCheck: () => void;
  found: ReactNode;
  note?: ReactNode;
  action?: ReactNode;
  /** A newer integration that can be installed. */
  proxy: ProxyView | null;
  onUpdateProxy: () => void;
}) {
  const t = useT();
  return (
    <Section title={t('agents.launch.runtime')} data-testid="agent-runtime-card" data-state={state}>
      <Row
        label={t('agents.launch.runtime.which')}
        help={kind === 'managed' && <span className="mono" data-testid="agent-runtime-path">{managedPath ?? t('agents.launch.managedNotInstalled')}</span>}
        control={(
          <Segmented size="sm" label={t('agents.launch.runtime')} value={kind} onValueChange={onKind} testIdPrefix="agent-runtime-kind"
                     options={[{ value: 'managed', label: t('agents.launch.managed') }, { value: 'custom', label: t('agents.launch.custom') }]} />
        )}
      >
        {kind === 'custom' && (
          <div className="agent-path">
            <Input
              code
              aria-label={t('agents.launch.customPath')}
              data-testid="agent-runtime-input"
              value={path}
              spellCheck={false}
              autoComplete="off"
              placeholder="/absolute/path/to/cli"
              readOnly={probing}
              aria-invalid={invalid || undefined}
              onChange={event => onPath(event.target.value)}
              onBlur={onPathDone}
            />
            {/* Leaving the field starts a check. The press that left it for this button still counts. */}
            <Button icon={<FolderOpen />} disabled={busy && !probing} data-testid="agent-runtime-choose" onClick={onPick}>{t('agents.launch.choose')}</Button>
            <Button disabled={busy || probing || !canCheck} data-testid="agent-recheck-runtime" onClick={onCheck}>{t('agents.launch.check')}</Button>
          </div>
        )}
      </Row>
      <Row label={found} help={note} control={action} />
      {proxy?.latestVersion && (
        <Row label={fill(t('agents.proxy.runtime.updateLine'), { latest: proxy.latestVersion })} data-testid="agent-proxy-update-line"
             control={<Button size="sm" onClick={onUpdateProxy}>{t('agents.proxy.runtime.update')}</Button>} />
      )}
    </Section>
  );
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

/** That section in the launch editor, which saves it with the rest. */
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
        return <Button size="sm" data-testid="agent-runtime-use-anyway" onClick={onUseAnyway}>{t('agents.launch.runtime.useAnyway')}</Button>;
      case 'switch-managed':
        return <Button size="sm" data-testid="agent-runtime-switch-managed" onClick={() => onDraft({ kind: 'managed', path: draft.path })}>{t('agents.launch.runtime.switchManaged')}</Button>;
      case 'look-on-path':
        return <Button size="sm" data-testid="agent-runtime-look-on-path" disabled={busy || probing} onClick={onLookOnPath}>{t('agents.launch.runtime.lookOnPath')}</Button>;
      case 'cancel':
        return <Button size="sm" data-testid="agent-runtime-cancel-check" onClick={onCancelCheck}>{t('agents.launch.runtime.cancel')}</Button>;
      case 'check-again':
        return <Button size="sm" data-testid="agent-runtime-check-again" disabled={busy || probing} onClick={onCheck}>{t('agents.launch.runtime.checkAgain')}</Button>;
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
        <Button size="sm" icon={<RefreshCw />} data-testid="agent-check-update" onClick={onCheckForUpdate}>
          {t('agents.launch.checkUpdate')}
        </Button>
      );
    }
    return null;
  }

  return (
    <RuntimeSection
      state={line.state}
      kind={draft.kind}
      onKind={kind => onDraft({ kind, path: kind === 'custom' && !draft.path ? saved.path : draft.path })}
      managedPath={managedPath}
      path={draft.path}
      onPath={path => onDraft({ kind: 'custom', path })}
      onPathDone={() => { if (dirty && absolutePath(draft.path)) onCheck(); }}
      invalid={line.blocks && dirty}
      busy={busy}
      probing={probing}
      canCheck={!dirty || absolutePath(draft.path)}
      onPick={onPick}
      onCheck={onCheck}
      found={<Status state={line.look} data-testid={`agent-runtime-${line.state}`}>{line.text}</Status>}
      note={draft.kind === 'managed' && !proxyGated && !dirty && agent.cli.version && (
        <span data-testid="agent-runtime-installed">
          {installedOn ? fill(t('agents.launch.runtime.installedOn'), { date: installedOn }) : t('agents.launch.managedSource')}
        </span>
      )}
      action={actionButton()}
      proxy={proxy?.state === 'update' && gate !== 'v19' ? proxy : null}
      onUpdateProxy={onUpdateProxy}
    />
  );
}
