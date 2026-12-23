/**
 * Settings › Conversations › Slack Bridge (v0.8.2 WS-3d;
 * docs/releases/0.8.2/design/slack-bridge.md, mockups/slack-bridge.html),
 * extended for 0.8.3 WS-4 (docs/releases/0.8.3/slack-bridge-contract.md on
 * feat/0.8.3-slack-channel-backbone @ c273598e).
 *
 * A Form page: the Bridge card with the overall switch (applies at once),
 * You on Slack (member ID and the optional owner token), Bots (one Slack app
 * each, created through the manifest API when the app management pair is
 * saved, or by hand from the manifest), Channels (cross-host discovery: sync
 * state, Sync now, Stop relaying), Reactions, App management (the token
 * pair), the legacy shared app when it is in use, and a floating save bar.
 * Connect, Replace tokens, the credential dialogs, Update / Delete Slack app
 * and Disconnect apply at once. Tokens never enter this page's state: they
 * live in their dialog's inputs until the request is sent, and the page only
 * reads the Host's presence flags.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { ArrowRight, Building2, Copy, Hash, KeyRound, MessagesSquare, MoreHorizontal, Plus, RefreshCw, Waypoints, X } from 'lucide-react';
import {
  loadSlackBridgeManifest,
  loadSlackBridgePrimaryManifest,
  SlackBridgeRequestError,
  type SlackBridgeBot,
  type SlackBridgeLocalChannel,
  type SlackBridgePrimaryTestResult,
  type SlackBridgeStatus,
} from '../../api.js';
import { useAnchoredMenu } from '../../components/ContextMenu.js';
import { toast } from '../../feedback.js';
import { useT } from '../../i18n/index.js';
import { useOperationDispatchOptional } from '../../operations/use-operations.js';
import {
  createSlackBridgeBotApp,
  requestSlackBridgeSync,
  saveSlackBridgeConfig,
  setSlackBridgeEnabled,
  testSlackBridgeShared,
} from '../../operations/slack-bridge.js';
import { Button, Card, Chip, Dialog, EmptyState, IconButton, Section, Switch, cx } from '../../ui/index.js';
import type { SettingsPageProps } from '../registry.js';
import { openBots, useSlackBridgeApp } from '../slack-bridge/app-bridge.js';
import { BotRow, type BotRowActions } from '../slack-bridge/BotRow.js';
import { ConnectDialog } from '../slack-bridge/ConnectDialog.js';
import { AppTokensDialog, ClearCredentialDialog, OwnerTokenDialog } from '../slack-bridge/CredentialDialogs.js';
import { DeleteAppDialog, StopRelayDialog, UpdateAppDialog, type CreatedApp } from '../slack-bridge/AppDialogs.js';
import { syncErrorLeadKey } from '../slack-bridge/error-copy.js';
import { errorText, fmt, type Translate } from '../slack-bridge/copy.js';
import { DisconnectDialog } from '../slack-bridge/DisconnectDialog.js';
import { failureCauses, Note, CheckList, sharedChecks, Spinner, StatusChip } from '../slack-bridge/parts.js';
import { RelayChannelDialog } from '../slack-bridge/RelayChannelDialog.js';
import { ReplaceTokensDialog } from '../slack-bridge/ReplaceTokensDialog.js';
import { SharedAppDialog } from '../slack-bridge/SharedAppDialog.js';
import {
  changesSummary,
  DEFAULT_DONE,
  DEFAULT_THINKING,
  draftChanges,
  draftFrom,
  draftProblems,
  hasProblems,
  rebaseDraft,
  savePatch,
  stripColons,
  type ReactionDraft,
  type SlackBridgeDraft,
} from '../slack-bridge/form-model.js';
import {
  botName,
  bridgeSummary,
  canManageApps,
  channelName,
  chipFor,
  isConfigured,
  managementPair,
  normalizeState,
  relayedMappings,
  relayState,
  sharedConfigured,
  sharedTokensLine,
  syncSummary,
} from '../slack-bridge/status-model.js';
import { useSlackBridgeStatus } from '../slack-bridge/use-slack-bridge-status.js';

/** Nothing is drawn for a first read under this long (S1). */
const SKELETON_DELAY_MS = 300;

export function SlackBridgePage({ navigate }: SettingsPageProps) {
  const t = useT() as Translate;
  const model = useSlackBridgeStatus();
  const { phase } = model;

  if (phase.kind === 'loading') return <LoadingView t={t} />;
  if (phase.kind === 'unavailable') {
    const im = phase.reason === 'im_unavailable';
    return (
      <EmptyState
        kind="unavailable"
        className="slb-unavailable"
        data-testid="sb-unavailable"
        data-reason={im ? 'im_unavailable' : 'unsupported'}
        icon={<Waypoints />}
        title={t('slackBridge.unavailable.title')}
        description={t(im ? 'slackBridge.unavailable.bodyIm' : 'slackBridge.unavailable.bodyUnsupported')}
        action={(
          <div className="slb-actions">
            {!im && <Button variant="primary" onClick={() => navigate('updates')} data-testid="sb-unavailable-updates">{t('slackBridge.unavailable.updates')}</Button>}
            <Button onClick={model.reload} data-testid="sb-unavailable-retry">{t('slackBridge.unavailable.retry')}</Button>
          </div>
        )}
      />
    );
  }
  if (phase.kind === 'error') {
    const failure = phase.error instanceof SlackBridgeRequestError ? phase.error : null;
    const detail = failure && failure.status > 0
      ? failure.error || fmt(t, 'slackBridge.loadError.status', { status: failure.status })
      : t('slackBridge.loadError.network');
    return (
      <EmptyState
        kind="unavailable"
        className="slb-unavailable"
        data-testid="sb-load-error"
        icon={<Waypoints />}
        title={t('slackBridge.loadError.title')}
        description={detail}
        action={<Button onClick={model.reload} data-testid="sb-load-retry">{t('slackBridge.unavailable.retry')}</Button>}
      />
    );
  }
  return <SlackBridgeForm t={t} status={phase.status} replace={model.replace} refresh={model.refresh} markSyncing={model.markSyncing} />;
}

function LoadingView({ t }: { t: Translate }) {
  const [show, setShow] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setShow(true), SKELETON_DELAY_MS);
    return () => clearTimeout(timer);
  }, []);
  return (
    <div className="slb-loading" role="status" aria-label={t('slackBridge.loading')} data-testid="sb-loading">
      {show && (
        <>
          <div className="slb-skel slb-skel-card" />
          <div className="slb-skel slb-skel-caption" />
          <div className="slb-skel slb-skel-card" />
          <div className="slb-skel slb-skel-caption" />
          <div className="slb-skel slb-skel-card slb-skel-tall" />
        </>
      )}
    </div>
  );
}

type DialogState =
  | { kind: 'connect'; bot: SlackBridgeBot; app?: CreatedApp }
  | { kind: 'replace'; bot: SlackBridgeBot }
  | { kind: 'unbind'; bot: SlackBridgeBot }
  | { kind: 'shared' }
  | { kind: 'relay' }
  | { kind: 'ownerToken'; replacing: boolean }
  | { kind: 'clearOwner' }
  | { kind: 'appTokens'; replacing: boolean }
  | { kind: 'clearPair' }
  | { kind: 'updateApp'; bot: SlackBridgeBot; appId: string }
  | { kind: 'deleteApp'; bot: SlackBridgeBot; appId: string }
  | { kind: 'stop'; gianConvId: string; name: string }
  | { kind: 'leave'; resume: () => void };

type SaveState = { kind: 'idle' } | { kind: 'saving' } | { kind: 'failed'; text: string };

const withColons = (code: string) => (code ? `:${stripColons(code)}:` : '');

function SlackBridgeForm({ t, status, replace, refresh, markSyncing }: {
  t: Translate;
  status: SlackBridgeStatus;
  replace: (status: SlackBridgeStatus) => void;
  refresh: () => Promise<void>;
  markSyncing: () => void;
}) {
  const dispatch = useOperationDispatchOptional();
  const app = useSlackBridgeApp();
  const openMenu = useAnchoredMenu();
  const ids = { owner: useId(), ownerHelp: useId(), autoHelp: useId(), thinkingHelp: useId(), doneHelp: useId() };

  // ── The save-bar draft (never a token) ────────────────────────────────
  const [draft, setDraft] = useState<SlackBridgeDraft>(() => draftFrom(status));
  const base = useRef(status);
  useEffect(() => {
    if (base.current === status) return;
    const previous = base.current;
    base.current = status;
    setDraft(current => rebaseDraft(previous, status, current));
  }, [status]);
  const changes = useMemo(() => draftChanges(status, draft), [status, draft]);
  const problems = useMemo(() => draftProblems(t, draft), [t, draft]);
  const [save, setSave] = useState<SaveState>({ kind: 'idle' });
  const [ownerError, setOwnerError] = useState<string | null>(null);
  const [focused, setFocused] = useState<'thinking' | 'done' | null>(null);
  const saving = save.kind === 'saving';
  const dirty = changes.any;

  const [pendingEnabled, setPendingEnabled] = useState<boolean | null>(null);
  const [dialog, setDialog] = useState<DialogState | null>(null);
  const [sharedTest, setSharedTest] = useState<{ result?: SlackBridgePrimaryTestResult; text?: string } | null>(null);
  const [sharedTesting, setSharedTesting] = useState(false);
  const sharedMoreRef = useRef<HTMLButtonElement>(null);
  // 0.8.3: apps this page created or updated (the Host's answer, no secret),
  // the bot whose app is being created, and Sync now.
  const [createdApps, setCreatedApps] = useState<Record<string, CreatedApp>>({});
  const [creatingFor, setCreatingFor] = useState<string | null>(null);
  const [syncRequesting, setSyncRequesting] = useState(false);

  const enabled = pendingEnabled ?? status.enabled;
  const summary = bridgeSummary(t, { ...status, enabled });
  const primary = status.primaryApp;
  const shared = sharedConfigured(primary);
  const firstRun = !status.enabled && !status.bots.some(isConfigured) && !shared;
  const relayed = relayedMappings(status);
  const addedIds = new Set(draft.added.map(row => row.gianConvId));
  const unmapped = status.unmappedLocalChannels.filter(channel => !addedIds.has(channel.gianConvId));
  const autoAllowed = primary.botTokenSet;
  const manage = canManageApps(status);
  const pair = managementPair(status);
  const sync = syncSummary(t, status);
  const relay = relayState(status);
  // The legacy shared app (0.8.2) is only drawn when it is still in use.
  const showLegacy = shared || status.autoChannels || draft.auto;

  // ── Announce a bot's state change once (§9) ───────────────────────────
  const [announcement, setAnnouncement] = useState('');
  const seenStates = useRef<Map<string, string> | null>(null);
  useEffect(() => {
    const next = new Map(status.bots.map(bot => [bot.botId, normalizeState(bot.connectionState)] as const));
    const before = seenStates.current;
    seenStates.current = next;
    if (!before) return;
    const changed = status.bots.filter(bot => before.has(bot.botId) && before.get(bot.botId) !== next.get(bot.botId));
    if (changed.length > 0) {
      setAnnouncement(changed.map(bot => `${botName(bot)}, ${t(chipFor(bot.connectionState).labelKey)}`).join('. '));
    }
  }, [status.bots, t]);

  // ── Applies at once: the switch ───────────────────────────────────────
  const toggle = (next: boolean) => {
    if (pendingEnabled !== null) return;
    setPendingEnabled(next);
    setSlackBridgeEnabled(dispatch, next).then(
      answer => { setPendingEnabled(null); replace(answer); },
      (error: unknown) => {
        setPendingEnabled(null);
        toast({ kind: 'error', message: fmt(t, next ? 'slackBridge.toggle.failedOn' : 'slackBridge.toggle.failedOff', { error: errorText(t, error) }) });
      },
    );
  };

  // ── Save bar ──────────────────────────────────────────────────────────
  const canSave = dirty && !saving && !hasProblems(problems);
  const doSave = useCallback(() => {
    if (!canSave) return;
    setSave({ kind: 'saving' });
    setOwnerError(null);
    const patch = savePatch(status, draft);
    saveSlackBridgeConfig(dispatch, patch).then(
      answer => {
        base.current = answer;
        setDraft(draftFrom(answer));
        setSave({ kind: 'idle' });
        replace(answer);
      },
      (error: unknown) => {
        const failure = error instanceof SlackBridgeRequestError ? error : null;
        if (failure?.status === 400 && patch.ownerSlackUserId !== undefined && /member|owner/i.test(failure.error)) {
          setOwnerError(t('slackBridge.owner.invalid'));
          setSave({ kind: 'idle' });
          return;
        }
        setSave({ kind: 'failed', text: fmt(t, 'slackBridge.save.failed', { error: errorText(t, error) }) });
      },
    );
  }, [canSave, dispatch, draft, replace, status, t]);
  const discard = useCallback(() => {
    setDraft(draftFrom(status));
    setSave({ kind: 'idle' });
    setOwnerError(null);
  }, [status]);

  // ⌘S saves while the save bar is shown (§9).
  useEffect(() => {
    if (!dirty) return;
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === 's') {
        event.preventDefault();
        doSave();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [dirty, doSave]);

  // Leaving with unsaved edits asks first (§8). The shell has no guard API,
  // so the Settings nav and Back are intercepted before they navigate.
  const bypass = useRef(false);
  useEffect(() => {
    if (!dirty) return;
    const onClick = (event: MouseEvent) => {
      if (bypass.current) return;
      const target = (event.target as Element | null)?.closest?.('[data-testid^="settings8-nav-"], [data-testid="settings-back"]');
      if (!target || target.getAttribute('data-testid') === 'settings8-nav-slack-bridge') return;
      event.preventDefault();
      event.stopPropagation();
      setDialog({
        kind: 'leave',
        resume: () => {
          bypass.current = true;
          try { (target as HTMLElement).click(); } finally { bypass.current = false; }
        },
      });
    };
    document.addEventListener('click', onClick, true);
    return () => document.removeEventListener('click', onClick, true);
  }, [dirty]);

  // ── Rows ──────────────────────────────────────────────────────────────
  const applyBot = useCallback((bot: SlackBridgeBot) => {
    replace({ ...status, bots: status.bots.map(item => (item.botId === bot.botId ? bot : item)) });
    void refresh();
  }, [refresh, replace, status]);

  const copyManifest = (load: () => Promise<{ manifestJson: string }>) => {
    load().then(manifest => navigator.clipboard.writeText(manifest.manifestJson)).then(
      () => toast({ kind: 'success', message: t('slackBridge.manifest.copied') }),
      (error: unknown) => toast({ kind: 'error', message: fmt(t, 'slackBridge.manifest.copyFailed', { error: errorText(t, error) }) }),
    );
  };

  const forgetCreated = (botId: string) => setCreatedApps(current => {
    if (!(botId in current)) return current;
    const next = { ...current };
    delete next[botId];
    return next;
  });

  const createApp = (bot: SlackBridgeBot) => {
    if (creatingFor) return;
    setCreatingFor(bot.botId);
    createSlackBridgeBotApp(dispatch, bot.botId).then(
      result => {
        setCreatingFor(null);
        setCreatedApps(current => ({ ...current, [bot.botId]: { ...result, action: 'create' } }));
        toast({ kind: 'success', message: fmt(t, 'slackBridge.appCreated.toastCreated', { bot: botName(bot), app: result.appId }) });
      },
      (error: unknown) => {
        setCreatingFor(null);
        toast({ kind: 'error', message: fmt(t, 'slackBridge.appCreate.failed', { bot: botName(bot), error: errorText(t, error, 'apps') }) });
      },
    );
  };

  const botActions: BotRowActions = {
    connect: bot => setDialog({ kind: 'connect', bot }),
    replace: bot => setDialog({ kind: 'replace', bot }),
    disconnect: bot => setDialog({ kind: 'unbind', bot }),
    copyManifest: bot => copyManifest(() => loadSlackBridgeManifest(bot.botId)),
    dmRetried: result => applyBot(result.bot),
    createApp,
    updateApp: (bot, appId) => setDialog({ kind: 'updateApp', bot, appId }),
    deleteApp: (bot, appId) => setDialog({ kind: 'deleteApp', bot, appId }),
    connectCreated: (bot, created) => setDialog({ kind: 'connect', bot, app: created }),
    dismissCreated: bot => forgetCreated(bot.botId),
  };

  const testShared = () => {
    if (sharedTesting) return;
    setSharedTesting(true);
    setSharedTest(null);
    testSlackBridgeShared(dispatch).then(
      result => { setSharedTesting(false); setSharedTest({ result }); },
      (error: unknown) => { setSharedTesting(false); setSharedTest({ text: errorText(t, error) }); },
    );
  };
  const sharedMore = () => {
    const button = sharedMoreRef.current;
    if (!button) return;
    openMenu(button, [
      { id: 'manifest', label: t('slackBridge.menu.manifest'), icon: Copy, onSelect: () => { button.focus(); copyManifest(loadSlackBridgePrimaryManifest); } },
      { id: 'replace', label: t('slackBridge.channels.replace'), icon: KeyRound, onSelect: () => { button.focus(); setDialog({ kind: 'shared' }); } },
    ]);
  };
  // A shared test result clears when the shared app's state changes.
  const primaryKey = `${primary.connectionState}|${primary.errorCode ?? ''}`;
  const lastPrimaryKey = useRef(primaryKey);
  useEffect(() => {
    if (lastPrimaryKey.current === primaryKey) return;
    lastPrimaryKey.current = primaryKey;
    setSharedTest(null);
  }, [primaryKey]);

  // ── Channels: Sync now and Stop relaying ──────────────────────────────
  const syncNow = () => {
    if (syncRequesting || status.syncing || !status.running) return;
    setSyncRequesting(true);
    requestSlackBridgeSync(dispatch).then(
      () => { setSyncRequesting(false); markSyncing(); void refresh(); },
      (error: unknown) => {
        setSyncRequesting(false);
        toast({ kind: 'error', message: fmt(t, 'slackBridge.sync.requestFailed', { error: errorText(t, error, 'sync') }) });
        void refresh();
      },
    );
  };

  const channelStopped = (gianConvId: string, name: string) => {
    const mapping = status.localChannelMappings.find(item => item.gianConvId === gianConvId);
    replace({
      ...status,
      localChannelMappings: status.localChannelMappings.filter(item => item.gianConvId !== gianConvId),
      unmappedLocalChannels: mapping
        ? [...status.unmappedLocalChannels, { gianConvId, ...(mapping.name ? { name: mapping.name } : {}), ...(mapping.kind ? { kind: mapping.kind } : {}) }]
          .sort((a, b) => channelName(a).localeCompare(channelName(b)))
        : status.unmappedLocalChannels,
    });
    toast({ kind: 'success', message: fmt(t, 'slackBridge.channels.stopped', { channel: name }) });
    void refresh();
  };

  const setReaction = (key: 'thinking' | 'done', next: Partial<ReactionDraft>) =>
    setDraft(current => ({ ...current, [key]: { ...current[key], ...next } }));

  const reactionRow = (key: 'thinking' | 'done') => {
    const value = draft[key];
    const fallback = key === 'thinking' ? DEFAULT_THINKING : DEFAULT_DONE;
    const label = t(key === 'thinking' ? 'slackBridge.reactions.working' : 'slackBridge.reactions.done');
    const help = t(key === 'thinking' ? 'slackBridge.reactions.workingHint' : 'slackBridge.reactions.doneHint');
    const helpId = key === 'thinking' ? ids.thinkingHelp : ids.doneHelp;
    const changed = key === 'thinking' ? changes.thinking : changes.done;
    const problem = problems[key];
    return (
      <div className="slb-row" data-testid={`sb-reaction-${key}`}>
        <div className="slb-row-text">
          <strong>{label}</strong>
          <span id={helpId}>{problem ?? help}</span>
        </div>
        <div className="slb-row-controls">
          <span className={cx('slb-input-wrap slb-emoji', changed && value.on && 'is-changed', !!problem && 'is-invalid', !value.on && 'is-off')}>
            <input
              className="slb-input slb-mono"
              aria-label={label}
              aria-describedby={helpId}
              aria-invalid={problem ? true : undefined}
              value={focused === key ? value.code : withColons(value.code)}
              placeholder={`:${fallback}:`}
              disabled={!value.on || saving}
              spellCheck={false}
              autoComplete="off"
              onFocus={() => { setFocused(key); if (value.code && !value.code.startsWith(':')) setReaction(key, { code: withColons(value.code) }); }}
              onBlur={() => { setFocused(null); setReaction(key, { code: stripColons(value.code) }); }}
              onChange={event => setReaction(key, { code: event.target.value })}
              data-testid={`sb-reaction-${key}-input`}
            />
          </span>
          <Switch checked={value.on} label={label} disabled={saving} onCheckedChange={on => setReaction(key, { on })} data-testid={`sb-reaction-${key}-switch`} />
        </div>
      </div>
    );
  };

  const primaryState = shared ? normalizeState(primary.connectionState) : 'unconfigured';

  let sharedNote: ReactNode = null;
  if (sharedTest?.result) {
    const result = sharedTest.result;
    sharedNote = result.ok ? (
      <Note tone="ok" title={t('slackBridge.test.ok')} onDismiss={() => setSharedTest(null)} dismissLabel={t('slackBridge.common.dismiss')} testId="sb-shared-test">
        <CheckList items={sharedChecks(t, result)} />
      </Note>
    ) : (
      <Note tone="err" title={t('slackBridge.test.fail')} onDismiss={() => setSharedTest(null)} dismissLabel={t('slackBridge.common.dismiss')} testId="sb-shared-test"
        action={<Button size="sm" onClick={() => setDialog({ kind: 'shared' })}>{t('slackBridge.channels.replace')}</Button>}>
        <CheckList items={sharedChecks(t, result)} />
        <span>{[...failureCauses(t, { authTest: result.authTest, socketMode: result.socketMode, userAuth: result.userAuth }), t('slackBridge.test.unchanged')].join(' ')}</span>
      </Note>
    );
  } else if (sharedTest?.text) {
    sharedNote = (
      <Note tone="err" title={t('slackBridge.test.fail')} onDismiss={() => setSharedTest(null)} dismissLabel={t('slackBridge.common.dismiss')} testId="sb-shared-test">
        <span>{sharedTest.text}</span>
      </Note>
    );
  }

  const syncBusy = syncRequesting || status.syncing === true;

  return (
    <div className={cx('slb-page', dirty && 'has-savebar')} id="settings-section-slackBridge" data-testid="slack-bridge-page" aria-busy={saving || undefined}>
      <div className="slb-sr-only" aria-live="polite" data-testid="sb-announce">{announcement}</div>

      {/* 1 · Bridge card */}
      <Card className="slb-card" data-testid="sb-bridge-card" data-tone={summary.tone}>
        <div className="slb-row slb-bridge-row">
          <span className={`slb-bigdot slb-bigdot-${summary.tone}`} aria-hidden />
          <div className="slb-row-text">
            <strong data-testid="sb-bridge-title">{summary.title}</strong>
            <span data-testid="sb-bridge-summary">{summary.summary}</span>
          </div>
          <div className="slb-row-controls">
            <Switch checked={enabled} label={t('slackBridge.bridge.switch')} onCheckedChange={toggle} data-testid="sb-bridge-switch" />
          </div>
        </div>
      </Card>

      {firstRun && (
        <Card className="slb-card slb-steps" data-testid="sb-get-started" aria-label={t('slackBridge.start.label')} role="group">
          {[1, 2, 3].map(n => (
            <div key={n} className="slb-step">
              <b aria-hidden>{n}</b>
              <div>
                <strong>{t(`slackBridge.start.${n}.title`)}</strong>
                <span>{t(`slackBridge.start.${n}.body`)}</span>
              </div>
            </div>
          ))}
        </Card>
      )}

      {/* 2 · You on Slack: member ID (save bar) and the optional owner token */}
      <Section title={t('slackBridge.owner.caption')} className="slb-section">
        <Card className="slb-card">
          <div className="slb-row">
            <div className="slb-row-text">
              <label htmlFor={ids.owner}><strong>{t('slackBridge.owner.label')}</strong></label>
              <span id={ids.ownerHelp} className={cx((problems.owner || ownerError) && 'slb-text-error')}>
                {ownerError ?? problems.owner ?? t('slackBridge.owner.hint')}
              </span>
            </div>
            <div className="slb-row-controls">
              <span className={cx('slb-input-wrap slb-owner', changes.owner && 'is-changed', !!(problems.owner || ownerError) && 'is-invalid')}>
                <input
                  id={ids.owner}
                  className="slb-input slb-mono"
                  value={draft.owner}
                  placeholder={t('slackBridge.owner.placeholder')}
                  spellCheck={false}
                  autoComplete="off"
                  disabled={saving}
                  aria-describedby={ids.ownerHelp}
                  aria-invalid={problems.owner || ownerError ? true : undefined}
                  onChange={event => { setOwnerError(null); setDraft(current => ({ ...current, owner: event.target.value })); }}
                  data-testid="sb-owner-input"
                />
              </span>
            </div>
          </div>
          <div className="slb-row" id="settings-control-slackBridge.ownerToken" data-testid="sb-owner-token-row" data-stored={status.hasUserToken ? 'yes' : 'no'}>
            <div className="slb-row-text">
              <strong>{t('slackBridge.ownerToken.label')} <span className="slb-quiet-inline">{t('slackBridge.field.optional')}</span></strong>
              <span>{t('slackBridge.ownerToken.hint')}</span>
            </div>
            <div className="slb-row-controls">
              <Chip tone={status.hasUserToken ? 'success' : 'neutral'} dot={!!status.hasUserToken} className={cx('slb-chip', !status.hasUserToken && 'slb-chip-outline')} data-testid="sb-owner-token-state">
                {t(status.hasUserToken ? 'slackBridge.credential.stored' : 'slackBridge.credential.notSet')}
              </Chip>
              <Button size="sm" onClick={() => setDialog({ kind: 'ownerToken', replacing: !!status.hasUserToken })} data-testid="sb-owner-token-set">
                {t(status.hasUserToken ? 'slackBridge.credential.replace' : 'slackBridge.credential.set')}
              </Button>
              {status.hasUserToken && (
                <Button size="sm" variant="ghost" className="slb-danger-text" onClick={() => setDialog({ kind: 'clearOwner' })} data-testid="sb-owner-token-clear">
                  {t('slackBridge.credential.clear')}
                </Button>
              )}
            </div>
          </div>
        </Card>
      </Section>

      {/* 3 · Bots */}
      <Section title={t('slackBridge.bots.caption')} aside={<span className="slb-aside">{t('slackBridge.bots.note')}</span>} className="slb-section">
        <Card className="slb-card" data-testid="sb-bots">
          {status.bots.length === 0 ? (
            <EmptyState
              className="slb-empty-inset"
              data-testid="sb-bots-empty"
              icon={<Waypoints />}
              title={t('slackBridge.bots.empty.title')}
              description={t('slackBridge.bots.empty.body')}
              action={<Button onClick={() => openBots(app)} data-testid="sb-open-bots">{t('slackBridge.bots.empty.action')}</Button>}
            />
          ) : status.bots.map(bot => (
            <BotRow key={bot.botId} t={t} bot={bot} ownerSlackUserId={status.ownerSlackUserId} dispatch={dispatch} actions={botActions}
              canManageApps={manage} created={createdApps[bot.botId] ?? null} creating={creatingFor === bot.botId} />
          ))}
          <p className="slb-card-foot" data-testid="sb-messages-mode"><MessagesSquare aria-hidden />{t('slackBridge.bots.messagesMode')}</p>
        </Card>
      </Section>

      {/* 4 · Channels: cross-host discovery */}
      <Section title={t('slackBridge.channels.caption')} className="slb-section" data-testid="sb-channels">
        <Card className="slb-card" id="settings-control-slackBridge.channels">
          <div className="slb-row" data-testid="sb-sync-row" data-phase={sync.phase}>
            <div className="slb-row-text">
              <strong>{t('slackBridge.sync.title')}</strong>
              <span data-testid="sb-sync-summary">{syncBusy ? <><Spinner />{' '}{sync.phase === 'syncing' ? sync.text : t('slackBridge.sync.syncing')}</> : sync.text}</span>
            </div>
            <div className="slb-row-controls">
              <Button size="sm" icon={syncBusy ? <Spinner /> : <RefreshCw />} onClick={syncNow} disabled={syncBusy || !status.running}
                aria-busy={syncBusy || undefined} title={!status.running ? t('slackBridge.sync.needsBridge') : undefined} data-testid="sb-sync-now">
                {syncBusy ? t('slackBridge.sync.syncingShort') : t('slackBridge.sync.now')}
              </Button>
            </div>
          </div>
          {status.syncErrorCode && !status.syncing && (
            <div className="slb-shared-note" aria-live="polite">
              <Note tone="warn" title={t(syncErrorLeadKey(status.syncErrorCode))} testId="sb-sync-error">
                <span className="slb-mono">{status.syncErrorCode}</span>
                <span>{t('slackBridge.sync.errorFollow')}</span>
              </Note>
            </div>
          )}
          <p className="slb-card-text" data-testid="sb-channels-explain">{t('slackBridge.channels.explain')}</p>
          {relayed.length === 0 && draft.added.length === 0 ? (
            <div className="slb-row slb-channels-empty" data-testid="sb-channels-empty">
              <Hash className="slb-row-icon" aria-hidden />
              <div className="slb-row-text">
                <strong>{t('slackBridge.channels.emptyTitle')}</strong>
                <span>{t('slackBridge.channels.emptyBody')}</span>
              </div>
            </div>
          ) : (
            <div className="slb-relayed" data-testid="sb-relayed">
              {relayed.map(mapping => {
                const name = channelName(mapping);
                return (
                  <div key={mapping.gianConvId} className="slb-row slb-chan" data-testid={`sb-channel-${mapping.gianConvId}`} data-relay={relay}>
                    <Hash className="slb-row-icon" aria-hidden />
                    <div className="slb-row-text">
                      <strong>{name}</strong>
                      <span className="slb-chan-ids">
                        <span>{t('slackBridge.channels.slackLabel')} <span className="slb-mono">{mapping.slackChannelId}</span></span>
                        <span aria-hidden>·</span>
                        <span>{t('slackBridge.channels.gianLabel')} <span className="slb-mono">{mapping.gianConvId}</span></span>
                      </span>
                    </div>
                    <div className="slb-row-controls">
                      <Chip tone={relay === 'relaying' ? 'success' : 'neutral'} dot className="slb-chip" data-testid={`sb-channel-state-${mapping.gianConvId}`}>
                        {t(relay === 'relaying' ? 'slackBridge.channels.relaying' : 'slackBridge.channels.paused')}
                      </Chip>
                      <Button size="sm" variant="ghost" onClick={() => setDialog({ kind: 'stop', gianConvId: mapping.gianConvId, name })} disabled={saving}
                        data-testid={`sb-channel-stop-${mapping.gianConvId}`}>
                        {t('slackBridge.channels.stop')}
                      </Button>
                    </div>
                  </div>
                );
              })}
              {draft.added.map(row => (
                <MapRow key={row.gianConvId} t={t} name={channelName(row)} value={row.slackChannelId} changed problem={problems.channels[row.gianConvId]} disabled={saving}
                  testId={`sb-map-${row.gianConvId}`}
                  onChange={next => setDraft(current => ({ ...current, added: current.added.map(item => (item.gianConvId === row.gianConvId ? { ...item, slackChannelId: next } : item)) }))}
                  onRemove={() => setDraft(current => ({ ...current, added: current.added.filter(item => item.gianConvId !== row.gianConvId) }))} />
              ))}
            </div>
          )}
          <div className="slb-row slb-addmap">
            <Button size="sm" variant="ghost" icon={<Plus />} onClick={() => setDialog({ kind: 'relay' })} disabled={saving} data-testid="sb-relay-open">
              {t('slackBridge.channels.add')}
            </Button>
            <span className="slb-quiet-inline">{t('slackBridge.channels.dmNote')}</span>
          </div>
        </Card>
      </Section>

      {/* 5 · Reactions */}
      <Section title={t('slackBridge.reactions.caption')} className="slb-section" data-testid="sb-reactions">
        <Card className="slb-card">
          {reactionRow('thinking')}
          {reactionRow('done')}
        </Card>
      </Section>

      {/* 6 · App management: the configuration token pair */}
      <Section title={t('slackBridge.apps.caption')} className="slb-section" data-testid="sb-apps">
        <Card className="slb-card" id="settings-control-slackBridge.appManagement">
          <div className="slb-row" data-testid="sb-app-tokens-row" data-pair={pair}>
            <div className="slb-row-text">
              <strong>{t('slackBridge.apps.pairLabel')} <span className="slb-quiet-inline">{t('slackBridge.field.optional')}</span></strong>
              <span>{t(pair === 'partial' ? 'slackBridge.apps.pairPartial' : 'slackBridge.apps.pairHint')}</span>
            </div>
            <div className="slb-row-controls">
              <Chip tone={pair === 'saved' ? 'success' : pair === 'partial' ? 'danger' : 'neutral'} dot={pair !== 'none'}
                className={cx('slb-chip', pair === 'none' && 'slb-chip-outline')} data-testid="sb-app-tokens-state">
                {t(pair === 'saved' ? 'slackBridge.credential.stored' : pair === 'partial' ? 'slackBridge.credential.incomplete' : 'slackBridge.credential.notSet')}
              </Chip>
              <Button size="sm" onClick={() => setDialog({ kind: 'appTokens', replacing: pair !== 'none' })} data-testid="sb-app-tokens-set">
                {t(pair === 'none' ? 'slackBridge.credential.set' : 'slackBridge.credential.replace')}
              </Button>
              {pair !== 'none' && (
                <Button size="sm" variant="ghost" className="slb-danger-text" onClick={() => setDialog({ kind: 'clearPair' })} data-testid="sb-app-tokens-clear">
                  {t('slackBridge.credential.clear')}
                </Button>
              )}
            </div>
          </div>
          <p className="slb-card-text" data-testid="sb-apps-manual">{t(manage ? 'slackBridge.apps.withPair' : 'slackBridge.apps.manual')}</p>
        </Card>
      </Section>

      {/* 7 · The legacy shared app (0.8.2), only while it is in use */}
      {showLegacy && (
        <Section title={t('slackBridge.legacy.caption')} className="slb-section" data-testid="sb-legacy">
          <Card className="slb-card">
            <div className="slb-row" data-testid="sb-shared-row" data-state={primaryState}>
              <div className="slb-row-text">
                <strong>{t('slackBridge.channels.shared')}</strong>
                <span>{shared ? sharedTokensLine(t, primary) : t('slackBridge.channels.sharedHintOff')}</span>
              </div>
              <div className="slb-row-controls">
                <StatusChip state={primaryState} t={t} />
                {!shared ? (
                  <Button size="sm" onClick={() => setDialog({ kind: 'shared' })} data-testid="sb-shared-setup">{t('slackBridge.channels.setUp')}</Button>
                ) : (
                  <>
                    <Button size="sm" variant="ghost" onClick={testShared} disabled={sharedTesting} data-testid="sb-shared-test-button">
                      {sharedTesting ? <><Spinner />{t('slackBridge.action.testing')}</> : t('slackBridge.action.test')}
                    </Button>
                    <IconButton ref={sharedMoreRef} size="sm" label={fmt(t, 'slackBridge.action.more', { name: t('slackBridge.channels.shared') })}
                      icon={<MoreHorizontal />} aria-haspopup="menu" onClick={sharedMore} data-testid="sb-shared-more" />
                  </>
                )}
              </div>
            </div>
            {sharedNote && <div className="slb-shared-note" aria-live="polite">{sharedNote}</div>}

            <div className="slb-row" data-testid="sb-auto-row">
              <div className="slb-row-text">
                <strong>{t('slackBridge.channels.auto')}</strong>
                <span id={ids.autoHelp}>{autoAllowed ? t('slackBridge.channels.autoHint') : t('slackBridge.channels.autoNeedsShared')}</span>
              </div>
              <div className="slb-row-controls">
                <Switch
                  checked={draft.auto}
                  label={t('slackBridge.channels.auto')}
                  disabled={!autoAllowed || saving}
                  aria-disabled={!autoAllowed || undefined}
                  aria-describedby={ids.autoHelp}
                  className={cx(changes.auto && 'is-changed')}
                  onCheckedChange={auto => setDraft(current => ({ ...current, auto }))}
                  data-testid="sb-auto-switch"
                />
              </div>
            </div>
            <p className="slb-card-text">{t('slackBridge.legacy.note')}</p>
          </Card>
        </Section>
      )}

      {/* 8 · Footnote */}
      <p className="slb-footnote"><Building2 aria-hidden />{t('slackBridge.footnote')}</p>

      {/* Save bar */}
      {(dirty || save.kind === 'failed') && (
        <div className="slb-savebar" role="region" aria-label={t('slackBridge.save.unsaved')} data-testid="sb-savebar" data-state={save.kind}>
          {saving ? (
            <span className="slb-savebar-state"><Spinner />{t('slackBridge.save.saving')}</span>
          ) : save.kind === 'failed' ? (
            <span className="slb-savebar-state is-error" role="alert">{save.text}</span>
          ) : (
            <span className="slb-savebar-state is-dirty">{t('slackBridge.save.unsaved')}</span>
          )}
          {save.kind !== 'failed' && <span className="slb-quiet-inline" data-testid="sb-savebar-summary">{changesSummary(t, changes)}</span>}
          <span className="slb-spacer" />
          <Button variant="ghost" onClick={discard} disabled={saving} data-testid="sb-save-discard">{t('slackBridge.save.discard')}</Button>
          <Button variant="primary" onClick={doSave} disabled={!canSave} data-testid="sb-save">
            {saving ? <><Spinner inverse />{t('slackBridge.save.saving')}</> : save.kind === 'failed' ? <><RefreshCw />{t('slackBridge.save.retry')}</> : t('slackBridge.save.save')}
          </Button>
        </div>
      )}

      {/* Dialogs */}
      {dialog?.kind === 'connect' && (
        <ConnectDialog
          t={t}
          bot={dialog.bot}
          ownerSet={!!status.ownerSlackUserId}
          secretBackend={status.secretBackend}
          dispatch={dispatch}
          {...(dialog.app ? { startAtTokens: true, appId: dialog.app.appId } : {})}
          onClose={() => setDialog(null)}
          onDone={outcome => {
            setDialog(null);
            if (outcome.kind === 'connected' && outcome.result) {
              forgetCreated(dialog.bot.botId);
              applyBot(outcome.result.bot);
              toast({ kind: 'success', message: fmt(t, 'slackBridge.connect.done', { bot: botName(dialog.bot) }) });
            } else {
              toast({ kind: 'error', message: t('slackBridge.connect.goneBot') });
              void refresh();
            }
          }}
        />
      )}
      {dialog?.kind === 'replace' && (
        <ReplaceTokensDialog
          t={t}
          bot={dialog.bot}
          secretBackend={status.secretBackend}
          dispatch={dispatch}
          onClose={() => setDialog(null)}
          onDone={result => {
            setDialog(null);
            forgetCreated(dialog.bot.botId);
            applyBot(result.bot);
            toast({ kind: 'success', message: fmt(t, 'slackBridge.replace.done', { bot: botName(dialog.bot) }) });
          }}
          onGone={() => {
            setDialog(null);
            toast({ kind: 'error', message: t('slackBridge.connect.goneBot') });
            void refresh();
          }}
        />
      )}
      {dialog?.kind === 'unbind' && (
        <DisconnectDialog
          t={t}
          bot={dialog.bot}
          dispatch={dispatch}
          onClose={() => setDialog(null)}
          onDone={() => {
            const bot = dialog.bot;
            setDialog(null);
            applyBot({
              ...bot, configured: false, connectionState: 'unconfigured', botTokenSet: false, appTokenSet: false,
              botTokenMasked: undefined, appTokenMasked: undefined, lastError: undefined, errorCode: undefined,
              connectedAt: undefined, dmChannelId: undefined, dmError: undefined, dmErrorCode: undefined,
            });
            toast({ kind: 'success', message: fmt(t, 'slackBridge.unbind.done', { bot: botName(bot) }) });
          }}
          onFailed={error => toast({ kind: 'error', message: fmt(t, 'slackBridge.unbind.failed', { bot: botName(dialog.bot), error: errorText(t, error) }) })}
        />
      )}
      {dialog?.kind === 'shared' && (
        <SharedAppDialog
          t={t}
          primary={primary}
          secretBackend={status.secretBackend}
          dispatch={dispatch}
          onClose={() => setDialog(null)}
          onSaved={answer => {
            setDialog(null);
            setSharedTest(null);
            replace(answer);
            toast({ kind: 'success', message: t('slackBridge.shared.saved') });
          }}
        />
      )}
      {dialog?.kind === 'relay' && (
        <RelayChannelDialog
          t={t}
          channels={unmapped}
          onClose={() => setDialog(null)}
          onAdd={(channel: SlackBridgeLocalChannel, slackChannelId) => {
            setDialog(null);
            setDraft(current => ({
              ...current,
              added: [...current.added, { gianConvId: channel.gianConvId, ...(channel.name ? { name: channel.name } : {}), slackChannelId }],
            }));
          }}
        />
      )}
      {dialog?.kind === 'ownerToken' && (
        <OwnerTokenDialog
          t={t}
          replacing={dialog.replacing}
          secretBackend={status.secretBackend}
          dispatch={dispatch}
          onClose={() => setDialog(null)}
          onSaved={answer => { setDialog(null); replace(answer); toast({ kind: 'success', message: t('slackBridge.ownerToken.saved') }); }}
        />
      )}
      {dialog?.kind === 'clearOwner' && (
        <ClearCredentialDialog
          t={t}
          kind="owner"
          dispatch={dispatch}
          onClose={() => setDialog(null)}
          onCleared={answer => { setDialog(null); replace(answer); toast({ kind: 'success', message: t('slackBridge.ownerToken.cleared') }); }}
        />
      )}
      {dialog?.kind === 'appTokens' && (
        <AppTokensDialog
          t={t}
          replacing={dialog.replacing}
          secretBackend={status.secretBackend}
          dispatch={dispatch}
          onClose={() => setDialog(null)}
          onSaved={answer => { setDialog(null); replace(answer); toast({ kind: 'success', message: t('slackBridge.apps.saved') }); }}
        />
      )}
      {dialog?.kind === 'clearPair' && (
        <ClearCredentialDialog
          t={t}
          kind="pair"
          dispatch={dispatch}
          onClose={() => setDialog(null)}
          onCleared={answer => { setDialog(null); replace(answer); toast({ kind: 'success', message: t('slackBridge.apps.cleared') }); }}
        />
      )}
      {dialog?.kind === 'updateApp' && (
        <UpdateAppDialog
          t={t}
          bot={dialog.bot}
          appId={dialog.appId}
          dispatch={dispatch}
          onClose={() => setDialog(null)}
          onDone={result => {
            const bot = dialog.bot;
            setDialog(null);
            setCreatedApps(current => ({ ...current, [bot.botId]: { ...result, action: 'update' } }));
            toast({ kind: 'success', message: fmt(t, 'slackBridge.appCreated.toastUpdated', { bot: botName(bot), app: result.appId }) });
          }}
        />
      )}
      {dialog?.kind === 'deleteApp' && (
        <DeleteAppDialog
          t={t}
          bot={dialog.bot}
          appId={dialog.appId}
          dispatch={dispatch}
          onClose={() => setDialog(null)}
          onDone={result => {
            const bot = dialog.bot;
            setDialog(null);
            forgetCreated(bot.botId);
            toast({ kind: 'success', message: fmt(t, isConfigured(bot) ? 'slackBridge.appDelete.doneBound' : 'slackBridge.appDelete.done', { bot: botName(bot), app: result.appId }) });
            void refresh();
          }}
        />
      )}
      {dialog?.kind === 'stop' && (
        <StopRelayDialog
          t={t}
          gianConvId={dialog.gianConvId}
          name={dialog.name}
          dispatch={dispatch}
          onClose={() => setDialog(null)}
          onDone={() => { const { gianConvId, name } = dialog; setDialog(null); channelStopped(gianConvId, name); }}
        />
      )}
      {dialog?.kind === 'leave' && (
        <Dialog
          open
          role="alertdialog"
          size="sm"
          title={t('slackBridge.save.leave')}
          description={t('slackBridge.save.leaveBody')}
          onClose={() => setDialog(null)}
          hideClose
          data-testid="sb-leave-dialog"
          footer={(
            <>
              <Button onClick={() => setDialog(null)} data-autofocus="" data-testid="sb-leave-keep">{t('slackBridge.save.leaveKeep')}</Button>
              <Button variant="danger" data-testid="sb-leave-discard" onClick={() => {
                const resume = dialog.resume;
                setDialog(null);
                discard();
                resume();
              }}>{t('slackBridge.save.leaveDiscard')}</Button>
            </>
          )}
        />
      )}
    </div>
  );
}

function MapRow({ t, name, value, changed, problem, disabled, testId, onChange, onRemove }: {
  t: Translate;
  name: string;
  value: string;
  changed: boolean;
  problem?: string;
  disabled: boolean;
  testId: string;
  onChange: (value: string) => void;
  onRemove: () => void;
}) {
  const errorId = useId();
  return (
    <div className={cx('slb-row slb-map', changed && 'is-changed')} data-testid={testId}>
      <span className="slb-hash slb-mono"><Hash aria-hidden />{name}</span>
      <ArrowRight className="slb-arrow" aria-hidden />
      <span className={cx('slb-input-wrap slb-cid', changed && 'is-changed', !!problem && 'is-invalid')}>
        <input
          className="slb-input slb-mono"
          aria-label={`${t('slackBridge.channels.slackId')} · #${name}`}
          aria-invalid={problem ? true : undefined}
          aria-describedby={problem ? errorId : undefined}
          value={value}
          spellCheck={false}
          autoComplete="off"
          disabled={disabled}
          onChange={event => onChange(event.target.value)}
        />
      </span>
      {problem && <span id={errorId} className="slb-map-error">{problem}</span>}
      <span className="slb-spacer" />
      <IconButton size="sm" label={fmt(t, 'slackBridge.channels.remove', { channel: name })} icon={<X />} onClick={onRemove} disabled={disabled} data-testid={`${testId}-remove`} />
    </div>
  );
}
