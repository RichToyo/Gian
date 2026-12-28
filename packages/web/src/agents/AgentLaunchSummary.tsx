import { useEffect, useRef, useState } from 'react';
import { Download, Lock, RefreshCw } from 'lucide-react';
import type { RuntimeProbeResponse } from '@gian/shared';
import { useT } from '../i18n/index.js';
import { agentIdEntityKey } from '../operations/agents.js';
import { runtimeEntityKey } from '../operations/catalog.js';
import {
  useOperationDispatch,
  useOperationStore,
  usePendingOperations,
  waitForRunSettle,
} from '../operations/use-operations.js';
import { Button, PageBody, Row, SaveBar, Section, Status, type StatusState } from '../ui/index.js';
import { fill, stageLabel } from './ProxyProgress.js';
import { launchEditable, type AgentLaunchTabProps } from './launch-seam.js';
import { HoldTab } from '../workbench/dirty-tabs.js';
import { RuntimeSection, type RuntimeKind } from './RuntimeCard.js';
import { cliStatusKind } from './proxy-model.js';

interface VLine {
  look: StatusState;
  text: string;
  testId: string;
}

/**
 * Launch of an agent whose provider takes no launch settings (agents-page.md
 * §10), or whose integration isn't there to say: the runtime can be changed,
 * its arguments are only shown.
 */
export function AgentLaunchSummary({
  agent, proxy, item, gate, hostLaunch, checking, top, onDirtyChange,
  onSaveRuntime, onRecheckRuntime, onPickRuntime, onUpdateProxy, onCheckForUpdate, onInstallRuntime,
}: AgentLaunchTabProps) {
  const t = useT();
  const dispatch = useOperationDispatch();
  const store = useOperationStore();
  const savedKind: RuntimeKind = agent.runtime?.kind === 'custom' ? 'custom' : 'managed';
  const savedPath = agent.runtime?.kind === 'custom' ? agent.runtime.path : '';
  const [kind, setKind] = useState<RuntimeKind>(savedKind);
  const [path, setPath] = useState(savedPath);
  const [probe, setProbe] = useState<{ path: string; result: RuntimeProbeResponse | null; error: string | null } | null>(null);
  const [probing, setProbing] = useState(false);
  const [saving, setSaving] = useState(false);
  const agentRuns = usePendingOperations(agentIdEntityKey(agent.id));
  const runtimeRuns = usePendingOperations(runtimeEntityKey(agent.pluginId));
  const busy = agentRuns.length > 0;

  // A new Agent or a saved change resets the draft.
  useEffect(() => {
    setKind(savedKind);
    setPath(savedPath);
    setProbe(null);
  }, [agent.id, savedKind, savedPath]);

  const dirty = kind !== savedKind || (kind === 'custom' && path.trim() !== savedPath);
  const dirtyChange = useRef(onDirtyChange);
  dirtyChange.current = onDirtyChange;
  useEffect(() => { dirtyChange.current?.(dirty); }, [dirty]);
  useEffect(() => () => dirtyChange.current?.(false), []);
  const pathValid = path.trim().startsWith('/') || path.trim().startsWith('~/');
  const proxyGated = gate === 'v16' || gate === 'v17' || gate === 'v18';

  async function check() {
    if (kind !== 'custom') return;
    if (!dirty) {
      await onRecheckRuntime();
      return;
    }
    if (!pathValid) return;
    const target = path.trim();
    setProbing(true);
    try {
      const settled = await waitForRunSettle(store, dispatch('catalog.probeRuntime', { pluginId: agent.pluginId, path: target }).id);
      setProbe({
        path: target,
        result: settled.phase === 'confirmed' ? settled.result as RuntimeProbeResponse : null,
        error: settled.phase === 'confirmed' ? null : settled.error ?? '',
      });
    } finally {
      setProbing(false);
    }
  }

  async function save() {
    if (!dirty || (kind === 'custom' && !pathValid)) return;
    setSaving(true);
    try {
      const ok = await onSaveRuntime(kind === 'custom' ? { kind: 'custom', path: path.trim() } : { kind: 'managed' });
      if (!ok) return;
      setProbe(null);
    } finally {
      setSaving(false);
    }
  }

  function vline(): VLine {
    if (gate === 'v16') return { look: 'off', text: t('agents.proxy.v16'), testId: 'agent-runtime-v16' };
    if (gate === 'v17') return { look: 'failed', text: t('agents.proxy.v17'), testId: 'agent-runtime-v17' };
    if (gate === 'v18') {
      return {
        look: 'busy', testId: 'agent-runtime-v18',
        text: `${t('agents.proxy.v18')}${proxy?.stage ? ` (${stageLabel(t, proxy).toLowerCase()})` : ''}`,
      };
    }
    if (probing || checking || runtimeRuns.length > 0 || agentRuns.some(run => run.name === 'agent.recheckRuntime')) {
      return { look: 'busy', text: t('agents.launch.v6'), testId: 'agent-runtime-v6' };
    }
    if (kind === 'custom' && dirty) {
      if (!probe || probe.path !== path.trim()) {
        return { look: 'off', text: t('agents.launch.unchecked'), testId: 'agent-runtime-unchecked' };
      }
      if (!probe.result) return { look: 'failed', text: probe.error || t('agents.launch.v4'), testId: 'agent-runtime-v4' };
      const profile = probe.result.profile;
      if (probe.result.readinessIssue) {
        return { look: 'failed', text: probe.result.readinessIssue.message, testId: 'agent-runtime-issue' };
      }
      if (profile.verification === 'incompatible') {
        return { look: 'failed', text: fill(t('agents.launch.v3'), { version: profile.version ?? '' }), testId: 'agent-runtime-v3' };
      }
      if (profile.verification === 'unverified') {
        return { look: 'setup', text: fill(t('agents.launch.v2'), { version: profile.version ?? '' }), testId: 'agent-runtime-v2' };
      }
      return { look: 'ready', text: fill(t('agents.launch.v1'), { version: profile.version ?? '' }), testId: 'agent-runtime-v1' };
    }
    const version = agent.cli.version ?? agent.runtimeProfile?.version ?? '';
    switch (cliStatusKind(agent)) {
      case 'runtime-incompatible':
        return { look: 'failed', text: fill(t('agents.launch.v3'), { version }), testId: 'agent-runtime-v3' };
      case 'runtime-missing':
        return { look: 'failed', text: t(savedKind === 'custom' ? 'agents.launch.v4' : 'agents.launch.managedMissing'), testId: 'agent-runtime-v4' };
      case 'runtime-not-executable':
        return { look: 'failed', text: t('agents.launch.v5'), testId: 'agent-runtime-v5' };
      case 'runtime-check-failed':
        return { look: 'setup', text: agent.cli.readinessIssue?.message ?? t('agents.launch.v7'), testId: 'agent-runtime-v7' };
      case 'needs-setup':
        return { look: 'failed', text: agent.cli.readinessIssue?.message ?? agent.cli.error ?? t('agents.status.needsSetup'), testId: 'agent-runtime-issue' };
      case 'runtime-unverified':
        return { look: 'setup', text: fill(t('agents.launch.v2'), { version }), testId: 'agent-runtime-v2' };
      default:
        return {
          look: 'ready',
          text: fill(t(savedKind === 'managed' ? 'agents.launch.v1Managed' : 'agents.launch.v1'), { version }),
          testId: 'agent-runtime-v1',
        };
    }
  }

  const line = vline();
  const managedPath = agent.cli.path ?? agent.runtimeProfile?.path ?? null;
  const showInstallRuntime = !proxyGated && kind === 'managed' && savedKind === 'managed'
    && agent.cli.state === 'missing' && onInstallRuntime && item?.availableActions.includes('install_runtime');
  const editable = launchEditable(gate, hostLaunch);
  const args = agent.launch?.customArgs ?? [];
  const argsNote = proxyGated
    ? t('agents.proxy.args.pending')
    : gate === 'v19'
      ? t('agents.proxy.v19')
      : !hostLaunch
        ? t('agents.launch.v15')
        : t('agents.launch.args.note');

  const locked = (words: string) => <><Lock aria-hidden className="agent-lock" />{words}</>;
  const undo = () => { setKind(savedKind); setPath(savedPath); setProbe(null); };

  return (
    <>
      <PageBody label={t('agents.tab.launch')} testId="agent-launch-summary">
        {dirty && <HoldTab />}
        {top}
        <RuntimeSection
          kind={kind}
          onKind={next => { setKind(next); setProbe(null); }}
          managedPath={managedPath}
          path={path}
          onPath={next => { setPath(next); setProbe(null); }}
          onPathDone={() => { if (dirty && pathValid) void check(); }}
          invalid={kind === 'custom' && path.trim().length > 0 && !pathValid}
          busy={busy}
          probing={probing}
          canCheck={!dirty || pathValid}
          onPick={() => { void onPickRuntime(path).then(picked => { if (picked) { setPath(picked); setProbe(null); } }); }}
          onCheck={() => { void check(); }}
          found={<Status state={line.look} data-testid={line.testId}>{line.text}</Status>}
          note={kind === 'managed' && !proxyGated && !dirty && agent.cli.version && t('agents.launch.managedSource')}
          action={dirty ? undefined : showInstallRuntime ? (
            <Button variant="primary" size="sm" icon={<Download />} data-testid="agent-install-runtime" disabled={runtimeRuns.length > 0} onClick={onInstallRuntime}>
              {t('agents.launch.installRuntime')}
            </Button>
          ) : kind === 'managed' && !proxyGated && proxy && !proxy.localBuild && proxy.state !== 'update' && proxy.state !== 'updating' ? (
            <Button size="sm" icon={<RefreshCw />} data-testid="agent-check-update" onClick={onCheckForUpdate}>{t('agents.launch.checkUpdate')}</Button>
          ) : undefined}
          proxy={proxy?.state === 'update' && gate !== 'v19' ? proxy : null}
          onUpdateProxy={onUpdateProxy}
        />

        <Section title={t('agents.launch.args')} about={gate === 'v19' ? locked(argsNote) : argsNote} data-testid="agent-args-card" aria-readonly={!editable || undefined}>
          <Row label={t('agents.launch.args.yours')} off={!editable || proxyGated}>
            {args.length > 0
              ? <div className="agent-args">{args.map((arg, index) => <span key={`${index}:${arg}`} className="agent-arg">{arg}</span>)}</div>
              : <span className="ui-row-help">{t('agents.launch.args.none')}</span>}
          </Row>
        </Section>
        {gate === 'v19' && <Section title={t('agents.launch.env')} about={locked(t('agents.proxy.v19'))} aria-readonly data-testid="agent-env-card" />}
        {proxyGated && <Section title={t('agents.launch.preview')} about={t('agents.proxy.preview.pending')} data-testid="agent-preview-card" />}
      </PageBody>
      {dirty && (
        <SaveBar label={t('agents.launch.dirty')} actions={(
          <>
            <Button size="sm" disabled={saving} data-testid="agent-runtime-discard" onClick={undo}>{t('agents.launch.discard')}</Button>
            <Button variant="primary" size="sm" disabled={saving || busy || (kind === 'custom' && !pathValid)} data-testid="agent-runtime-save" onClick={() => { void save(); }}>
              {t('agents.launch.save')}
            </Button>
          </>
        )}>
          <Status state="changed">{t('agents.launch.dirty')}</Status>
        </SaveBar>
      )}
    </>
  );
}
