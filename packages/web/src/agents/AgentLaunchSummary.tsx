import { useEffect, useState } from 'react';
import { Download, FolderOpen, Lock, RefreshCw } from 'lucide-react';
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
import { Button, Card, Segmented, cx, type Tone } from '../ui/index.js';
import { StatusWord, fill, stageLabel } from './ProxyProgress.js';
import { launchEditable, type AgentLaunchTabProps } from './launch-seam.js';
import { cliStatusKind } from './proxy-model.js';

type RuntimeKind = 'managed' | 'custom';

interface VLine {
  tone: Tone;
  text: string;
  busy?: boolean;
  testId: string;
}

/**
 * Step 4a's Launch tab (agents-page.md §10): the Runtime card with the
 * managed facts or the custom path (V1–V7 from today's status fields, the
 * V16–V18 proxy gates first), the user's arguments read-only, and the
 * pending cards while the Proxy is missing. WS-4c swaps this for the full
 * editor through `launch-seam.ts`.
 */
export function AgentLaunchSummary({
  agent, proxy, item, gate, hostLaunch, checking,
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
    if (gate === 'v16') return { tone: 'neutral', text: t('agents.proxy.v16'), testId: 'agent-runtime-v16' };
    if (gate === 'v17') return { tone: 'danger', text: t('agents.proxy.v17'), testId: 'agent-runtime-v17' };
    if (gate === 'v18') {
      return {
        tone: 'accent', busy: true, testId: 'agent-runtime-v18',
        text: `${t('agents.proxy.v18')}${proxy?.stage ? ` (${stageLabel(t, proxy).toLowerCase()})` : ''}`,
      };
    }
    if (probing || checking || runtimeRuns.length > 0 || agentRuns.some(run => run.name === 'agent.recheckRuntime')) {
      return { tone: 'neutral', busy: true, text: t('agents.launch.v6'), testId: 'agent-runtime-v6' };
    }
    if (kind === 'custom' && dirty) {
      if (!probe || probe.path !== path.trim()) {
        return { tone: 'neutral', text: t('agents.launch.unchecked'), testId: 'agent-runtime-unchecked' };
      }
      if (!probe.result) return { tone: 'danger', text: probe.error || t('agents.launch.v4'), testId: 'agent-runtime-v4' };
      const profile = probe.result.profile;
      if (probe.result.readinessIssue) {
        return { tone: 'danger', text: probe.result.readinessIssue.message, testId: 'agent-runtime-issue' };
      }
      if (profile.verification === 'incompatible') {
        return { tone: 'danger', text: fill(t('agents.launch.v3'), { version: profile.version ?? '' }), testId: 'agent-runtime-v3' };
      }
      if (profile.verification === 'unverified') {
        return { tone: 'warning', text: fill(t('agents.launch.v2'), { version: profile.version ?? '' }), testId: 'agent-runtime-v2' };
      }
      return { tone: 'success', text: fill(t('agents.launch.v1'), { version: profile.version ?? '' }), testId: 'agent-runtime-v1' };
    }
    const version = agent.cli.version ?? agent.runtimeProfile?.version ?? '';
    switch (cliStatusKind(agent)) {
      case 'runtime-incompatible':
        return { tone: 'danger', text: fill(t('agents.launch.v3'), { version }), testId: 'agent-runtime-v3' };
      case 'runtime-missing':
        return { tone: 'danger', text: t(savedKind === 'custom' ? 'agents.launch.v4' : 'agents.launch.managedMissing'), testId: 'agent-runtime-v4' };
      case 'runtime-not-executable':
        return { tone: 'danger', text: t('agents.launch.v5'), testId: 'agent-runtime-v5' };
      case 'runtime-check-failed':
        return { tone: 'warning', text: agent.cli.readinessIssue?.message ?? t('agents.launch.v7'), testId: 'agent-runtime-v7' };
      case 'needs-setup':
        return { tone: 'danger', text: agent.cli.readinessIssue?.message ?? agent.cli.error ?? t('agents.status.needsSetup'), testId: 'agent-runtime-issue' };
      case 'runtime-unverified':
        return { tone: 'warning', text: fill(t('agents.launch.v2'), { version }), testId: 'agent-runtime-v2' };
      default:
        return {
          tone: 'success',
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

  return (
    <div className="agp-launch" data-testid="agent-launch-summary">
      <Card variant="padded" className="agp-card" data-testid="agent-runtime-card">
        <div className="agp-card-head">
          <strong>{t('agents.launch.runtime')}</strong>
          <Segmented
            size="sm"
            label={t('agents.launch.runtime')}
            value={kind}
            onValueChange={next => { setKind(next); setProbe(null); }}
            options={[
              { value: 'managed', label: t('agents.launch.managed') },
              { value: 'custom', label: t('agents.launch.custom') },
            ]}
            testIdPrefix="agent-runtime-kind"
          />
        </div>
        {kind === 'managed' ? (
          <div className="agp-rt">
            <span className="agp-mono" data-testid="agent-runtime-path">{managedPath ?? t('agents.launch.managedNotInstalled')}</span>
          </div>
        ) : (
          <div className="agp-rtedit">
            <input
              className={cx('agp-input agp-mono', line.tone === 'danger' && dirty && 'is-invalid')}
              aria-label={t('agents.launch.customPath')}
              data-testid="agent-runtime-input"
              value={path}
              spellCheck={false}
              placeholder="/absolute/path/to/cli"
              readOnly={probing}
              aria-invalid={kind === 'custom' && path.trim().length > 0 && !pathValid ? true : undefined}
              onChange={event => { setPath(event.target.value); setProbe(null); }}
              onBlur={() => { if (dirty && pathValid) void check(); }}
            />
            <Button variant="secondary" icon={<FolderOpen />} disabled={busy || probing}
                    data-testid="agent-runtime-choose"
                    onClick={() => { void onPickRuntime().then(picked => { if (picked) { setPath(picked); setProbe(null); } }); }}>
              {t('agents.launch.choose')}
            </Button>
            <Button variant="secondary" disabled={busy || probing || (dirty && !pathValid)}
                    data-testid="agent-recheck-runtime" onClick={() => { void check(); }}>
              {t('agents.launch.check')}
            </Button>
          </div>
        )}
        <div className="agp-vline">
          <StatusWord tone={line.tone} busy={line.busy} data-testid={line.testId}>{line.text}</StatusWord>
          {kind === 'managed' && !proxyGated && !dirty && agent.cli.version && (
            <span className="agp-muted agp-small">{t('agents.launch.managedSource')}</span>
          )}
          <span className="agp-spacer" />
          {dirty ? (
            <>
              <Button variant="ghost" size="sm" disabled={saving} data-testid="agent-runtime-discard"
                      onClick={() => { setKind(savedKind); setPath(savedPath); setProbe(null); }}>
                {t('agents.launch.discard')}
              </Button>
              <Button variant="primary" size="sm" disabled={saving || busy || (kind === 'custom' && !pathValid)}
                      data-testid="agent-runtime-save" onClick={() => { void save(); }}>
                {t('agents.launch.save')}
              </Button>
            </>
          ) : showInstallRuntime ? (
            <Button variant="primary" size="sm" icon={<Download />} data-testid="agent-install-runtime"
                    disabled={runtimeRuns.length > 0} onClick={onInstallRuntime}>
              {t('agents.launch.installRuntime')}
            </Button>
          ) : kind === 'managed' && !proxyGated && proxy && !proxy.localBuild && proxy.state !== 'update' && proxy.state !== 'updating' ? (
            <Button variant="ghost" size="sm" icon={<RefreshCw />} data-testid="agent-check-update" onClick={onCheckForUpdate}>
              {t('agents.launch.checkUpdate')}
            </Button>
          ) : null}
        </div>
        {proxy?.state === 'update' && proxy.latestVersion && gate !== 'v19' && (
          <p className="agp-update-line" data-testid="agent-proxy-update-line">
            <span>{fill(t('agents.proxy.runtime.updateLine'), { latest: proxy.latestVersion })}</span>
            <button type="button" className="agp-link" onClick={onUpdateProxy}>{t('agents.proxy.runtime.update')}</button>
          </p>
        )}
      </Card>

      <Card variant="padded" className={cx('agp-card', !editable || proxyGated ? 'is-dim' : null)}
            data-testid="agent-args-card" aria-readonly={!editable || undefined}>
        <div className="agp-card-head">
          <strong>{t('agents.launch.args')}</strong>
          <span className="agp-muted agp-small agp-note">
            {gate === 'v19' && <Lock aria-hidden className="agp-inline-ic" />}
            {argsNote}
          </span>
        </div>
        <div className="agp-argsec">
          <span className="agp-lbl">{t('agents.launch.args.yours')}</span>
          {args.length > 0 ? (
            <div className="agp-args">
              {args.map((arg, index) => <span key={`${index}:${arg}`} className="agp-arg">{arg}</span>)}
            </div>
          ) : (
            <span className="agp-muted agp-small agp-args-none">{t('agents.launch.args.none')}</span>
          )}
        </div>
      </Card>

      {gate === 'v19' && (
        <Card variant="padded" className="agp-card is-dim" aria-readonly data-testid="agent-env-card">
          <div className="agp-card-head">
            <strong>{t('agents.launch.env')}</strong>
            <span className="agp-muted agp-small agp-note"><Lock aria-hidden className="agp-inline-ic" />{t('agents.proxy.v19')}</span>
          </div>
        </Card>
      )}

      {proxyGated && (
        <Card variant="padded" className="agp-card is-dim" data-testid="agent-preview-card">
          <div className="agp-card-head">
            <strong>{t('agents.launch.preview')}</strong>
            <span className="agp-muted agp-small agp-note">{t('agents.proxy.preview.pending')}</span>
          </div>
        </Card>
      )}
    </div>
  );
}
