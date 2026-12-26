import { useEffect, useMemo, useRef, useState } from 'react';
import { Copy, RotateCcw } from 'lucide-react';
import type {
  AgentLaunchConfig,
  AgentLaunchPreview,
  AgentLaunchValidationResult,
  AgentProbeResult,
  ProviderLaunchCatalog,
  RuntimeDiscoverResponse,
  RuntimeProbeResponse,
} from '@gian/shared';
import { loadAgentImpact, loadAgentLaunch, loadProviderLaunchCatalog, type AgentLaunchSaveResult } from '../api.js';
import { toast } from '../feedback.js';
import { useT } from '../i18n/index.js';
import { agentIdEntityKey, type CreateAgentOperationResult } from '../operations/agents.js';
import { useOperationDispatch, useOperationStore, usePendingOperations, waitForRunSettle } from '../operations/use-operations.js';
import { Button, Card, Chip, Dialog } from '../ui/index.js';
import '../styles/agents-launch.css';
import { HoldTab } from '../workbench/dirty-tabs.js';
import { AgentLaunchSummary } from './AgentLaunchSummary.js';
import { AgentsConfirmDialog, type AgentsConfirmRequest } from './AgentsConfirmDialog.js';
import { ArgsEditor } from './ArgsEditor.js';
import { CommandPreview, type PreviewState } from './CommandPreview.js';
import { EnvEditor } from './EnvEditor.js';
import { StatusWord, fill } from './ProxyProgress.js';
import { RuntimeCard, absolutePath, runtimeDirty, runtimeLine, savedRuntime, type RuntimeDraft, type RuntimeProbe } from './RuntimeCard.js';
import { launchEditable, type AgentLaunchTabProps } from './launch-seam.js';
import {
  buildLaunchPatch,
  buildPreviewPatch,
  draftChanges,
  draftDirty,
  draftFromConfig,
  duplicateLaunch,
  gianEnvLine,
  hasBlockingIssue,
  hostIssues,
  isDefaultLaunch,
  launchProviderSupported,
  mergeIssues,
  notSetKeys,
  pendingSecretKeys,
  resetSummary,
  validateDraft,
  type LaunchDraft,
} from './launch-model.js';
import { registerLaunchOperations } from './launch-operations.js';

registerLaunchOperations();

const PREVIEW_DEBOUNCE_MS = 300;

interface HostLaunch {
  agentId: string;
  launch: AgentLaunchConfig | null;
  catalog: ProviderLaunchCatalog | null;
  /** When Gian installed the managed runtime (`runtimeInstalledAt`). */
  installedAt: string | null;
}

const isPreview = (value: unknown): value is AgentLaunchPreview =>
  !!value && typeof value === 'object' && Array.isArray((value as AgentLaunchPreview).argv);

const isCatalog = (value: unknown): value is ProviderLaunchCatalog =>
  !!value && typeof value === 'object' && Array.isArray((value as ProviderLaunchCatalog).lockedArgs);

const isLaunchConfig = (value: unknown): value is AgentLaunchConfig =>
  !!value && typeof value === 'object' && Array.isArray((value as AgentLaunchConfig).customArgs);

/**
 * The Launch tab (v0.8.2 WS-4c, agents-page.md §4–7): Runtime, Startup
 * arguments, Environment and the Command preview, edited locally until Save
 * in the sticky bar. Save asks before it stops running sessions (V13, the
 * Host's count), maps the Host's validation onto rows, then re-probes.
 *
 * Gates: V15 (no `features.agentLaunch`) shows the arguments and environment
 * read-only; V16–V18 keep the user's part editable while Gian's part waits for
 * the proxy; V19 makes both cards read-only. Agents outside Claude Code and
 * Codex keep step 4a's summary unless the Host's catalog supports them (Q11).
 *
 * Secret values: typed into write-only fields, held in this component's state
 * only, sent once in the PUT body, cleared on Save, Discard and unmount.
 */
export function AgentLaunchTab(props: AgentLaunchTabProps) {
  const {
    agent, proxy, item, gate, hostLaunch, checking,
    onSaveRuntime, onRecheckRuntime, onPickRuntime, onUpdateProxy, onCheckForUpdate, onInstallRuntime,
    onAgentsChanged, onDirtyChange,
  } = props;
  const t = useT();
  const dispatch = useOperationDispatch();
  const store = useOperationStore();
  const agentRuns = usePendingOperations(agentIdEntityKey(agent.id));
  const busy = agentRuns.length > 0;

  // ── Host data ────────────────────────────────────────────────────────────
  const [host, setHost] = useState<HostLaunch>({ agentId: agent.id, launch: null, catalog: null, installedAt: null });
  const [saved, setSaved] = useState<LaunchDraft>(() => draftFromConfig(agent.launch));
  const [draft, setDraft] = useState<LaunchDraft>(saved);
  const draftRef = useRef(draft);
  draftRef.current = draft;

  useEffect(() => {
    let cancelled = false;
    const initial = draftFromConfig(agent.launch);
    setHost({ agentId: agent.id, launch: null, catalog: null, installedAt: null });
    setSaved(initial);
    setDraft(initial);
    setHostValidation(null);
    setKeptFlags(new Set());
    setSaveError(null);
    if (!hostLaunch) return () => { cancelled = true; };
    void (async () => {
      let launch: AgentLaunchConfig | null = null;
      let catalog: ProviderLaunchCatalog | null = null;
      let installedAt: string | null = null;
      try {
        const state = await loadAgentLaunch(agent.id);
        launch = isLaunchConfig(state?.launch) ? state.launch : null;
        catalog = isCatalog(state?.catalog) ? state.catalog : null;
        installedAt = typeof state?.runtimeInstalledAt === 'string' ? state.runtimeInstalledAt : null;
      } catch {
        // An older Host: fall back to the Agent's own redacted launch.
      }
      if (!catalog) {
        try {
          const loaded = await loadProviderLaunchCatalog(agent.pluginId);
          catalog = isCatalog(loaded) ? loaded : null;
        } catch {
          catalog = null;
        }
      }
      if (cancelled) return;
      setHost({ agentId: agent.id, launch, catalog, installedAt });
      if (launch) {
        const next = draftFromConfig(launch);
        setSaved(next);
        setDraft(current => (draftDirty(current, initial) ? current : next));
      }
    })();
    return () => { cancelled = true; };
  }, [agent.id, hostLaunch]);

  const catalog = host.agentId === agent.id ? host.catalog : null;
  const providerKey = agent.proxy ?? agent.pluginId;
  const providerSupported = launchProviderSupported({ catalog, hostLaunch: host.launch, agentLaunch: agent.launch, providerKey });

  // ── Runtime draft ────────────────────────────────────────────────────────
  const savedRt = savedRuntime(agent);
  const [draftRt, setDraftRt] = useState<RuntimeDraft>(savedRt);
  const [probe, setProbe] = useState<RuntimeProbe | null>(null);
  const [probing, setProbing] = useState(false);
  const [acknowledged, setAcknowledged] = useState<string | null>(null);
  const probeSeq = useRef(0);
  useEffect(() => {
    setDraftRt(savedRt);
    setProbe(null);
    setProbing(false);
    probeSeq.current += 1;
  }, [agent.id, savedRt.kind, savedRt.path]);

  // ── Validation ──────────────────────────────────────────────────────────
  const [hostValidation, setHostValidation] = useState<AgentLaunchValidationResult | null>(null);
  const [keptFlags, setKeptFlags] = useState<ReadonlySet<string>>(() => new Set());
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  /** The restart confirm is open: Save waits on the user, not the Host. */
  const [asking, setAsking] = useState(false);
  const [previewState, setPreviewState] = useState<PreviewState>({ kind: 'loading' });
  const [previewKey, setPreviewKey] = useState<string | null>(null);

  const proxyGated = gate === 'v16' || gate === 'v17' || gate === 'v18';
  const editable = launchEditable(gate, hostLaunch) && !saving;
  const rtDirty = runtimeDirty(draftRt, savedRt);
  const launchDirty = draftDirty(draft, saved);
  const dirty = rtDirty || launchDirty;
  // The Agents page guards Agent and tab switches while this is dirty (§4.5).
  const dirtyChangeRef = useRef(onDirtyChange);
  dirtyChangeRef.current = onDirtyChange;
  useEffect(() => { dirtyChangeRef.current?.(dirty); }, [dirty]);
  useEffect(() => () => dirtyChangeRef.current?.(false), []);
  const previewBody = useMemo(() => ({
    launch: buildPreviewPatch(draft),
    ...(rtDirty && (draftRt.kind === 'managed' || absolutePath(draftRt.path))
      ? { runtime: draftRt.kind === 'managed' ? { kind: 'managed' as const } : { kind: 'custom' as const, path: draftRt.path.trim() } }
      : {}),
  }), [draft, rtDirty, draftRt.kind, draftRt.path]);
  const currentKey = JSON.stringify(previewBody);
  const previewCurrent = previewState.kind === 'ready' && previewKey === currentKey;

  const clientIssues = useMemo(() => validateDraft(draft, catalog), [draft, catalog]);
  const hostSide = hostIssues(hostValidation ?? (previewCurrent && previewState.kind === 'ready' ? previewState.preview.validation : null), draft, catalog);
  const issues = mergeIssues(clientIssues, hostSide).filter(issue => !(issue.code === 'UNKNOWN_FLAG' && issue.token && keptFlags.has(issue.token)));
  const blocking = hasBlockingIssue(issues);
  const line = runtimeLine(t, { agent, proxy, gate, draft: draftRt, saved: savedRt, probe, probing, checking });
  const showPreview = hostLaunch && gate !== 'v19';
  // The command can't run while the runtime is too old, missing, not
  // executable or still being checked (V3–V6): the card waits, as in the
  // mockup. The preview is still loaded for Gian's locked chips.
  const runtimeUnusable = line.state === 'v3' || line.state === 'v4' || line.state === 'v5' || line.state === 'v6';

  // ── Preview (Host-built, masked) ─────────────────────────────────────────
  useEffect(() => {
    if (!showPreview || !providerSupported || proxyGated) return;
    if (hasBlockingIssue(clientIssues)) return;
    if (previewKey === currentKey && previewState.kind !== 'failed') return;
    let cancelled = false;
    const body = previewBody;
    const timer = window.setTimeout(() => {
      void waitForRunSettle(store, dispatch('agent.previewLaunch', { agentId: agent.id, draft: body }).id).then(settled => {
        if (cancelled) return;
        setPreviewKey(JSON.stringify(body));
        setPreviewState(settled.phase === 'confirmed' && isPreview(settled.result)
          ? { kind: 'ready', preview: settled.result }
          : { kind: 'failed' });
      });
    }, previewKey === null ? 0 : PREVIEW_DEBOUNCE_MS);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [currentKey, showPreview, providerSupported, proxyGated, agent.id, hasBlockingIssue(clientIssues)]);

  useEffect(() => { setPreviewKey(null); setPreviewState({ kind: 'loading' }); }, [agent.id]);

  // ── Confirms ────────────────────────────────────────────────────────────
  const [confirm, setConfirm] = useState<AgentsConfirmRequest | null>(null);
  const [resetOpen, setResetOpen] = useState<{ running: number | null } | null>(null);

  async function runningCount(): Promise<number | null> {
    try {
      return (await loadAgentImpact(agent.id)).runningSessionCount;
    } catch {
      return agent.runningSessionCount ?? null;
    }
  }

  function confirmRestart(count: number | null): Promise<boolean> {
    return new Promise(resolve => {
      setConfirm({
        kind: 'restart',
        title: count === null
          ? t('agents.restart.titleUnknown')
          : fill(t(count === 1 ? 'agents.restart.title.one' : 'agents.restart.title.many'), { n: count }),
        body: count === null
          ? fill(t('agents.restart.bodyUnknown'), { name: agent.name })
          : fill(t(count === 1 ? 'agents.restart.body.one' : 'agents.restart.body.many'), { n: count, name: agent.name }),
        confirmLabel: t('agents.restart.confirm'),
        onConfirm: () => resolve(true),
        onCancel: () => resolve(false),
      });
    });
  }

  function applySaved(result: Extract<AgentLaunchSaveResult, { kind: 'saved' }>) {
    const next = draftFromConfig(result.agent?.launch ?? { supported: true, customArgs: draftRef.current.args, env: [], customEnv: {}, secretEnvKeys: [] });
    setSaved(next);
    setDraft(next);
    setHost(current => ({ ...current, launch: result.agent?.launch ?? current.launch }));
    setHostValidation(null);
    setPreviewKey(null);
  }

  async function putLaunch(agentId: string, read: () => ReturnType<typeof buildLaunchPatch> & { restartSessions?: boolean }): Promise<AgentLaunchSaveResult | string> {
    const settled = await waitForRunSettle(store, dispatch('agent.saveLaunch', { agentId, read }).id);
    if (settled.phase !== 'confirmed') return settled.error ?? '';
    return settled.result as AgentLaunchSaveResult;
  }

  async function save() {
    if (!dirty || blocking || line.blocks || saving) return;
    setSaving(true);
    setSaveError(null);
    try {
      if (launchDirty) {
        const count = await runningCount();
        if (count !== 0) {
          setAsking(true);
          const go = await confirmRestart(count).finally(() => setAsking(false));
          if (!go) return;
        }
        // Restart only what the user agreed to stop (V13): with no running
        // session the Host is told not to, so one that starts meanwhile isn't
        // stopped without asking. An unknown count asked "may stop" above.
        const restartSessions = count !== 0;
        const result = await putLaunch(agent.id, () => ({ ...buildLaunchPatch(draftRef.current), restartSessions }));
        if (typeof result === 'string') {
          setSaveError(fill(t('agents.launch.saveFailed'), { reason: result }).trim());
          return;
        }
        if (result.kind === 'invalid') {
          setHostValidation(result.validation);
          setSaveError(t('agents.launch.hostRefused'));
          return;
        }
        applySaved(result);
        if (!rtDirty) {
          toast({
            kind: 'success',
            message: result.stoppedSessions > 0
              ? fill(t(result.stoppedSessions === 1 ? 'agents.launch.savedStopped.one' : 'agents.launch.savedStopped.many'), { n: result.stoppedSessions })
              : t('agents.launch.saved'),
          });
        }
      }
      if (rtDirty) {
        // Sessions were stopped by the launch save above, so the runtime
        // save only asks when something still runs.
        const ok = await onSaveRuntime(draftRt.kind === 'custom' ? { kind: 'custom', path: draftRt.path.trim() } : { kind: 'managed' });
        if (ok) setProbe(null);
      } else {
        // §4.5: after save the status re-probes.
        void onRecheckRuntime().catch(() => false);
      }
    } finally {
      setSaving(false);
    }
  }

  function discard() {
    setDraft(saved);
    setDraftRt(savedRt);
    setProbe(null);
    setProbing(false);
    probeSeq.current += 1;
    setHostValidation(null);
    setSaveError(null);
  }

  function edit(next: LaunchDraft) {
    setDraft(next);
    setHostValidation(null);
    setSaveError(null);
  }

  async function openReset() {
    setResetOpen({ running: await runningCount() });
  }

  async function reset() {
    // The reset confirm names the sessions it stops only when the count is known.
    const restartSessions = (resetOpen?.running ?? 0) > 0;
    setResetOpen(null);
    setSaving(true);
    try {
      const result = await putLaunch(agent.id, () => ({ customArgs: [], env: [], restartSessions }));
      if (typeof result === 'string' || result.kind === 'invalid') {
        setSaveError(fill(t('agents.launch.saveFailed'), { reason: typeof result === 'string' ? result : result.message }).trim());
        return;
      }
      applySaved(result);
      toast({ kind: 'success', message: t('agents.launch.reset.done') });
      void onRecheckRuntime().catch(() => false);
    } finally {
      setSaving(false);
    }
  }

  async function duplicate() {
    const name = fill(t('agents.launch.duplicate.name'), { name: agent.name });
    const fail = (reason: string) => toast({ kind: 'error', message: fill(t('agents.launch.duplicate.failed'), { name: agent.name, reason }).trim() });
    const created = await waitForRunSettle(store, dispatch('agent.create', {
      name,
      pluginId: agent.pluginId,
      runtime: savedRt.kind === 'custom' ? { kind: 'custom', path: savedRt.path } : { kind: 'managed' },
      defaults: agent.defaults,
    }).id);
    if (created.phase !== 'confirmed') return fail(created.error ?? '');
    const copy = (created.result as CreateAgentOperationResult | undefined)?.agent;
    if (!copy) return fail('');
    const { patch, unsetSecrets } = duplicateLaunch(saved);
    if (patch.customArgs.length > 0 || patch.env.length > 0) {
      const result = await putLaunch(copy.id, () => ({ ...patch, restartSessions: false }));
      if (typeof result === 'string' || result.kind === 'invalid') return fail(typeof result === 'string' ? result : result.message);
    }
    toast({
      kind: 'success',
      message: unsetSecrets.length === 0
        ? fill(t('agents.launch.duplicate.done'), { name: copy.name })
        : fill(t(unsetSecrets.length === 1 ? 'agents.launch.duplicate.notSet.one' : 'agents.launch.duplicate.notSet.many'), { name: copy.name, keys: unsetSecrets.join(', ') }),
    });
    // The list shows the copy, selected, on its Launch tab.
    await onAgentsChanged?.(copy.id);
  }

  // ── Runtime actions ─────────────────────────────────────────────────────
  /** Check: the saved runtime again, or an unsaved path (`picked` from Choose… / Look on PATH). */
  async function check(picked?: string) {
    if (picked === undefined) {
      if (draftRt.kind !== 'custom') return;
      if (!rtDirty) {
        await onRecheckRuntime();
        return;
      }
    }
    const target = (picked ?? draftRt.path).trim();
    if (!absolutePath(target)) return;
    const seq = ++probeSeq.current;
    setProbing(true);
    try {
      let next: RuntimeProbe;
      if (hostLaunch) {
        const settled = await waitForRunSettle(store, dispatch('agent.probeLaunch', { agentId: agent.id, draft: { runtime: { kind: 'custom', path: target } } }).id);
        const result = settled.result as AgentProbeResult | undefined;
        next = settled.phase === 'confirmed' && result?.binary
          ? { path: target, result, error: null }
          : { path: target, result: null, error: settled.error ?? null };
      } else {
        // A Host before BE-1: the per-plugin probe (step 4a).
        const settled = await waitForRunSettle(store, dispatch('catalog.probeRuntime', { pluginId: agent.pluginId, path: target }).id);
        next = { path: target, result: settled.phase === 'confirmed' ? legacyProbe(settled.result as RuntimeProbeResponse) : null, error: settled.phase === 'confirmed' ? null : settled.error ?? null };
      }
      if (seq === probeSeq.current) setProbe(next);
    } finally {
      if (seq === probeSeq.current) setProbing(false);
    }
  }

  function cancelCheck() {
    probeSeq.current += 1;
    setProbing(false);
  }

  async function lookOnPath() {
    const settled = await waitForRunSettle(store, dispatch('catalog.discoverRuntime', { pluginId: agent.pluginId }).id);
    const found = settled.phase === 'confirmed' ? (settled.result as RuntimeDiscoverResponse | undefined)?.candidates?.[0]?.path : undefined;
    if (!found) {
      toast({ kind: 'info', message: t('agents.launch.runtime.nothingOnPath') });
      return;
    }
    setDraftRt({ kind: 'custom', path: found });
    setProbe(null);
    await check(found);
  }

  async function pick() {
    const picked = await onPickRuntime();
    if (picked) {
      setDraftRt({ kind: 'custom', path: picked });
      setProbe(null);
      if (picked !== savedRt.path) await check(picked);
    }
  }

  if (!providerSupported) return <AgentLaunchSummary {...props} />;

  const runtimeCard = (
    <RuntimeCard
      agent={agent}
      proxy={proxy}
      item={item}
      gate={gate}
      draft={draftRt}
      saved={savedRt}
      line={line}
      acknowledged={acknowledged === `${draftRt.kind}:${draftRt.path}`}
      busy={busy || saving}
      probing={probing}
      onDraft={next => { setDraftRt(next); setProbe(null); }}
      onCheck={() => { void check(); }}
      onCancelCheck={cancelCheck}
      onPick={() => { void pick(); }}
      onLookOnPath={() => { void lookOnPath(); }}
      onUseAnyway={() => setAcknowledged(`${draftRt.kind}:${draftRt.path}`)}
      onUpdateProxy={onUpdateProxy}
      onCheckForUpdate={onCheckForUpdate}
      {...(onInstallRuntime ? { onInstallRuntime } : {})}
      installedAt={host.agentId === agent.id ? host.installedAt : null}
    />
  );

  const changes = draftChanges(draft, saved, catalog);
  const summary = [
    rtDirty ? t('agents.launch.dirty.runtime') : null,
    changes.args > 0 ? fill(t(changes.args === 1 ? 'agents.launch.dirty.args.one' : 'agents.launch.dirty.args.many'), { n: changes.args }) : null,
    changes.env > 0 ? fill(t(changes.env === 1 ? 'agents.launch.dirty.env.one' : 'agents.launch.dirty.env.many'), { n: changes.env }) : null,
  ].filter(Boolean).join(', ');
  const blockedHere = (launchDirty && blocking) || line.blocks;
  const readOnlyNote = gate === 'v19' ? t('agents.proxy.v19') : null;
  const providerLabel = [catalog?.displayName ?? agent.proxyName, agent.cli.version].filter(Boolean).join(' ');
  const preview = previewState.kind === 'ready' ? previewState.preview : null;
  const removal = resetSummary(saved, catalog);

  return (
    <div className="agp-launch agl-launch" data-testid="agent-launch-tab" data-dirty={dirty || undefined}>
      {dirty && <HoldTab />}
      {runtimeCard}

      {!hostLaunch ? (
        <Card variant="padded" className="agp-card agl-card" aria-readonly data-testid="agent-launch-v15">
          <div className="agp-card-head">
            <strong>{t('agents.launch.v15.title')}</strong>
            <Chip>{t('agents.launch.v15.badge')}</Chip>
          </div>
          <p className="agl-v15 agp-muted">{t('agents.launch.v15.body')}</p>
        </Card>
      ) : (
        <>
          <ArgsEditor
            catalog={catalog}
            preview={proxyGated ? null : preview}
            providerLabel={providerLabel}
            args={draft.args}
            savedArgs={saved.args}
            issues={issues}
            editable={editable}
            pending={proxyGated}
            readOnlyNote={readOnlyNote}
            keptFlags={keptFlags}
            onKeepFlag={flag => setKeptFlags(current => new Set(current).add(flag))}
            onChange={args => edit({ ...draft, args })}
          />
          <EnvEditor
            rows={draft.env}
            issues={issues}
            editable={editable}
            readOnlyNote={readOnlyNote}
            gianEnv={proxyGated ? [] : gianEnvLine(preview, catalog)}
            onChange={env => edit({ ...draft, env })}
          />
          {proxyGated ? (
            <CommandPreview state={{ kind: 'pending' }} stale={false} />
          ) : showPreview && !hasBlockingIssue(issues) && !runtimeUnusable ? (
            <CommandPreview
              state={previewState}
              stale={previewState.kind === 'ready' && !previewCurrent}
              pendingSecrets={pendingSecretKeys(draft)}
              notSet={notSetKeys(draft)}
            />
          ) : null}
          {(editable || saving) && (
            <div className="agl-foot" data-testid="agent-launch-foot">
              {!isDefaultLaunch(saved) && (
                <Button variant="ghost" size="sm" icon={<RotateCcw />} data-testid="agent-launch-reset" disabled={saving || busy} onClick={() => { void openReset(); }}>
                  {t('agents.launch.reset')}
                </Button>
              )}
              <Button variant="ghost" size="sm" icon={<Copy />} data-testid="agent-launch-duplicate" disabled={saving} onClick={() => { void duplicate(); }}>
                {t('agents.launch.duplicate')}
              </Button>
            </div>
          )}
        </>
      )}

      {dirty && (
        <div className="agl-sticky" role="region" aria-label={t('agents.launch.dirty')} data-testid="agent-launch-dirty">
          <StatusWord tone="warning">{t('agents.launch.dirty')}</StatusWord>
          <span className="agp-muted agp-small" data-testid="agent-launch-dirty-summary">{summary}</span>
          {(saveError || blockedHere) && (
            <span className="agl-sticky-error agp-small" role="alert" data-testid="agent-launch-save-error">
              {saveError ?? t('agents.launch.blocked')}
            </span>
          )}
          <span className="agp-spacer" />
          <Button variant="ghost" size="sm" data-testid="agent-launch-discard" disabled={saving} onClick={discard}>{t('agents.launch.discard')}</Button>
          <Button variant="primary" size="sm" data-testid="agent-launch-save" disabled={saving || busy || blockedHere} onClick={() => { void save(); }}>
            {saving && !asking ? t('agents.launch.saving') : t('agents.launch.save')}
          </Button>
        </div>
      )}

      <AgentsConfirmDialog request={confirm} onClose={() => setConfirm(null)} />
      <Dialog
        open={resetOpen !== null}
        onClose={() => setResetOpen(null)}
        role="alertdialog"
        size="sm"
        className="agp-dialog"
        title={t('agents.launch.reset.title')}
        description={fill(t('agents.launch.reset.body'), { name: agent.name })}
        data-testid="agent-launch-reset-dialog"
        footer={(
          <>
            <Button variant="secondary" data-testid="agent-launch-reset-cancel" onClick={() => setResetOpen(null)}>{t('common.cancel')}</Button>
            <Button variant="danger" data-testid="agent-launch-reset-ok" onClick={() => { void reset(); }}>{t('agents.launch.reset.confirm')}</Button>
          </>
        )}
      >
        <div className="agl-reset">
          {removal.chips.length > 0 && (
            <div className="agl-reset-group">
              <span className="agp-lbl">{t('agents.launch.reset.args')}</span>
              <span className="agp-args">{removal.chips.map((chip, index) => <span key={index} className="agl-arg is-user">{chip}</span>)}</span>
            </div>
          )}
          {removal.keys.length > 0 && (
            <div className="agl-reset-group">
              <span className="agp-lbl">{t('agents.launch.reset.env')}</span>
              <span className="agp-mono agp-small">{removal.keys.join(' · ')}</span>
            </div>
          )}
          {resetOpen?.running ? (
            <p className="agp-small agp-muted">
              {fill(t(resetOpen.running === 1 ? 'agents.launch.reset.running.one' : 'agents.launch.reset.running.many'), { n: resetOpen.running })}
            </p>
          ) : null}
        </div>
      </Dialog>
    </div>
  );
}

/** Reads step 4a's per-plugin probe as an Agent probe (a Host before BE-1). */
function legacyProbe(response: RuntimeProbeResponse | undefined): AgentProbeResult | null {
  if (!response?.profile) return null;
  const profile = response.profile;
  const verification = profile.verification;
  return {
    ok: !response.readinessIssue,
    pluginId: profile.pluginId,
    runtimeKind: 'custom',
    binary: {
      ok: !response.readinessIssue,
      code: response.readinessIssue ? 'READINESS_ISSUE' : 'OK',
      path: profile.path ?? response.selectedPath,
      ...(profile.version ? { version: profile.version } : {}),
      verification,
      message: response.readinessIssue?.message ?? '',
    },
    validation: { valid: true, errors: [], warnings: [] },
    runningSessionCount: 0,
    runningSessionIds: [],
  };
}
