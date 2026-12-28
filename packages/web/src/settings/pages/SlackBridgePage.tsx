/**
 * Settings › Conversations › Slack Bridge (v0.8.2, 0.8.3; contract in
 * docs/releases/0.8.3/slack-bridge-contract.md): one header with the bridge's
 * state and its switch, which applies at once, and three parts under it.
 *
 * Overview: what the bridge does now, the first steps, you on Slack (member ID
 * and the optional owner token), the reactions. Bots: one Slack app each,
 * created through the manifest API when the app management pair is saved, or by
 * hand from the manifest, and that pair. Channels: discovery across Macs, what
 * is relayed, and the older shared app while it is in use. A Host with
 * onboarding (v0.8.5) helps to connect a bot: one dialog has the three ways.
 *
 * Fields wait for Save, in a bar under every part; Connect, Replace tokens, the
 * credential dialogs, Update / Delete Slack app and Disconnect apply at once.
 * Tokens never enter this page's state: they live in their dialog's inputs
 * until the request is sent, and the page only reads the Host's presence flags.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { Bot, Copy, Hash, KeyRound, LayoutGrid, MoreHorizontal, Plus, RefreshCw, Waypoints, X } from 'lucide-react';
import {
  loadSlackBridgeManifest,
  loadSlackBridgePrimaryManifest,
  SlackBridgeRequestError,
  type SlackBridgeAppResult,
  type SlackBridgeAppTokens,
  type SlackBridgeBot,
  type SlackBridgeLocalChannel,
  type SlackBridgePrimaryTestResult,
  type SlackBridgeStatus,
} from '../../api.js';
import { toast } from '../../feedback.js';
import { useT } from '../../i18n/index.js';
import { useOperationDispatchOptional } from '../../operations/use-operations.js';
import {
  createSlackBridgeBotApp,
  finishSlackBridgeBotSetup,
  renewSlackBridgeConfigToken,
  requestSlackBridgeSync,
  saveSlackBridgeConfig,
  saveSlackBridgeConfigToken,
  saveSlackBridgeManagementTokens,
  saveSlackBridgeOwnerToken,
  setSlackBridgeEnabled,
  testSlackBridgeShared,
} from '../../operations/slack-bridge.js';
import {
  Button, ContentHead, ContentTabs, EmptyLine, EmptyState, FieldError, IconButton, Input, PageBody, Row, SaveBar, Section, Spinner, Status, StepMark, Switch, tip, useMenuButton,
  type ContentTab,
} from '../../ui/index.js';
import { HoldTab } from '../../workbench/dirty-tabs.js';
import { useKeptState } from '../../workbench/kept-state.js';
import type { SettingsPageProps } from '../registry.js';
import { BRIDGE_PART, openBots, useSlackBridgeApp, type BridgePart } from '../slack-bridge/app-bridge.js';
import { BotRow, type BotRowActions, type Unfinished } from '../slack-bridge/BotRow.js';
import { ConnectDialog } from '../slack-bridge/ConnectDialog.js';
import { AppTokensDialog, ClearCredentialDialog, OwnerTokenDialog } from '../slack-bridge/CredentialDialogs.js';
import { DeleteAppDialog, StopRelayDialog, UpdateAppDialog, type CreatedApp } from '../slack-bridge/AppDialogs.js';
import { syncErrorLeadKey } from '../slack-bridge/error-copy.js';
import { errorText, fmt, plural, type Translate } from '../slack-bridge/copy.js';
import { DisconnectDialog } from '../slack-bridge/DisconnectDialog.js';
import { pairLine, SetUpDialog, useSlackConfigToken } from '../slack-bridge/onboarding.js';
import { BotState, CheckList, failureCauses, Note, sharedChecks } from '../slack-bridge/parts.js';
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
  undeliveredLines,
} from '../slack-bridge/status-model.js';
import { useSlackBridgeStatus } from '../slack-bridge/use-slack-bridge-status.js';

/** Nothing is said about a first read under this long. */
const LOADING_DELAY_MS = 300;

const PARTS: Array<ContentTab<BridgePart>> = [
  { key: 'overview', label: 'slackBridge.part.overview', icon: LayoutGrid, testId: 'sb-part-overview' },
  { key: 'bots', label: 'slackBridge.bots.caption', icon: Bot, testId: 'sb-part-bots' },
  { key: 'channels', label: 'slackBridge.channels.caption', icon: Hash, testId: 'sb-part-channels' },
];

export function SlackBridgePage({ navigate }: SettingsPageProps) {
  const t = useT() as Translate;
  const model = useSlackBridgeStatus();
  const { phase } = model;

  if (phase.kind === 'ready') return <SlackBridgeForm t={t} status={phase.status} replace={model.replace} refresh={model.refresh} markSyncing={model.markSyncing} />;
  return (
    <div className="page-entry">
      <ContentHead title={t('slackBridge.title')} />
      <PageBody>
        {phase.kind === 'loading' ? <Loading t={t} />
          : phase.kind === 'unavailable' ? <Unavailable t={t} im={phase.reason === 'im_unavailable'} onUpdates={() => navigate('updates')} onRetry={model.reload} />
          : (
            <EmptyState
              kind="unavailable"
              data-testid="sb-load-error"
              icon={<Waypoints />}
              title={t('slackBridge.loadError.title')}
              description={loadErrorWords(t, phase.error)}
              action={<Button onClick={model.reload} data-testid="sb-load-retry">{t('slackBridge.unavailable.retry')}</Button>}
            />
          )}
      </PageBody>
    </div>
  );
}

function loadErrorWords(t: Translate, error: unknown): string {
  const failure = error instanceof SlackBridgeRequestError ? error : null;
  if (!failure || failure.status <= 0) return t('slackBridge.loadError.network');
  return failure.error || fmt(t, 'slackBridge.loadError.status', { status: failure.status });
}

function Unavailable({ t, im, onUpdates, onRetry }: { t: Translate; im: boolean; onUpdates: () => void; onRetry: () => void }) {
  return (
    <EmptyState
      kind="unavailable"
      data-testid="sb-unavailable"
      data-reason={im ? 'im_unavailable' : 'unsupported'}
      icon={<Waypoints />}
      title={t('slackBridge.unavailable.title')}
      description={t(im ? 'slackBridge.unavailable.bodyIm' : 'slackBridge.unavailable.bodyUnsupported')}
      action={(
        <>
          {!im && <Button variant="primary" onClick={onUpdates} data-testid="sb-unavailable-updates">{t('slackBridge.unavailable.updates')}</Button>}
          <Button onClick={onRetry} data-testid="sb-unavailable-retry">{t('slackBridge.unavailable.retry')}</Button>
        </>
      )}
    />
  );
}

function Loading({ t }: { t: Translate }) {
  const [show, setShow] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setShow(true), LOADING_DELAY_MS);
    return () => clearTimeout(timer);
  }, []);
  return <div role="status" aria-label={t('slackBridge.loading')} data-testid="sb-loading">{show && <EmptyLine busy>{t('slackBridge.loading')}</EmptyLine>}</div>;
}

type DialogState =
  | { kind: 'setUp'; bot: SlackBridgeBot }
  | { kind: 'connect'; bot: SlackBridgeBot; app?: CreatedApp }
  | { kind: 'replace'; bot: SlackBridgeBot }
  | { kind: 'unbind'; bot: SlackBridgeBot }
  | { kind: 'shared' }
  | { kind: 'relay' }
  | { kind: 'ownerToken'; replacing: boolean }
  | { kind: 'clearOwner' }
  /** `then`: the bot whose dialog asked for them, and comes back after. */
  | { kind: 'appTokens'; replacing: boolean; then?: SlackBridgeBot }
  | { kind: 'clearPair' }
  | { kind: 'updateApp'; bot: SlackBridgeBot; appId: string }
  | { kind: 'deleteApp'; bot: SlackBridgeBot; appId: string }
  | { kind: 'stop'; gianConvId: string; name: string };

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
  const [part, setPart] = useKeptState<BridgePart>(BRIDGE_PART, 'overview');
  const ids = { owner: useId(), ownerHelp: useId(), tokenLabel: useId(), autoHelp: useId(), thinkingHelp: useId(), doneHelp: useId() };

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
  // 0.8.3: apps this page created or updated (the Host's answer, no secret),
  // the bot whose app is being created, and Sync now.
  const [createdApps, setCreatedApps] = useState<Record<string, CreatedApp>>({});
  const [creatingFor, setCreatingFor] = useState<string | null>(null);
  const [syncRequesting, setSyncRequesting] = useState(false);
  // v0.8.5: what the Host knows of the pair; it says so only when it helps to
  // connect a bot. And the bots whose tokens are saved without a connection.
  const [token, setToken] = useSlackConfigToken(status.hasConfigurationToken);
  const [renewing, setRenewing] = useState(false);
  const [unfinished, setUnfinished] = useState<Record<string, Unfinished>>({});

  const enabled = pendingEnabled ?? status.enabled;
  const summary = bridgeSummary(t, { ...status, enabled });
  const primary = status.primaryApp;
  const shared = sharedConfigured(primary);
  const firstRun = !status.enabled && !status.bots.some(isConfigured) && !shared;
  const relayed = relayedMappings(status);
  const addedIds = new Set(draft.added.map(row => row.gianConvId));
  const unmapped = status.unmappedLocalChannels.filter(channel => !addedIds.has(channel.gianConvId));
  const autoAllowed = primary.botTokenSet;
  const manage = token ? token.configured : canManageApps(status);
  const pair = manage ? 'saved' : managementPair(status) === 'partial' ? 'partial' : 'none';
  const sync = syncSummary(t, status);
  const lost = undeliveredLines(t, status);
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

  // ── v0.8.5: a Host that helps to connect ──────────────────────────────
  const setUnfinishedFor = (botId: string, next: Unfinished | null) => setUnfinished(({ [botId]: _gone, ...rest }) => (next ? { ...rest, [botId]: next } : rest));

  /** Connected is what the Host has seen live, not what was typed. */
  const finish = (bot: SlackBridgeBot, appId: string, turnOn: boolean, again = false) => {
    if (again) setUnfinishedFor(bot.botId, { appId, turnOn });
    finishSlackBridgeBotSetup(dispatch, bot.botId, appId, turnOn).then(
      report => {
        setUnfinishedFor(bot.botId, report.ok ? null : { appId, turnOn: false, waits: true, text: t('slackBridge.finish.notLive') });
        if (report.ok) toast({ kind: 'success', message: fmt(t, 'slackBridge.connect.done', { bot: botName(bot) }) });
        void refresh();
      },
      (error: unknown) => {
        setUnfinishedFor(bot.botId, { appId, turnOn, text: errorText(t, error) });
        void refresh();
      },
    );
  };
  // It came up after all.
  useEffect(() => {
    const live = new Set(status.bots.filter(bot => normalizeState(bot.connectionState) === 'connected').map(bot => bot.botId));
    setUnfinished(current => {
      const left = Object.entries(current).filter(([botId, item]) => !(item.waits && live.has(botId)));
      return left.length === Object.keys(current).length ? current : Object.fromEntries(left);
    });
  }, [status.bots]);

  /** Saves the pair, or removes it, where this Host takes it. */
  const savePair = async (tokens: SlackBridgeAppTokens | null) => {
    if (!token) { replace(await saveSlackBridgeManagementTokens(dispatch, tokens ?? { configurationToken: '', refreshToken: '' })); return; }
    setToken(await saveSlackBridgeConfigToken(dispatch, tokens));
    void refresh();
  };
  const renewPair = () => {
    if (renewing) return;
    setRenewing(true);
    renewSlackBridgeConfigToken(dispatch).then(
      next => { setRenewing(false); setToken(next); toast({ kind: 'success', message: t('slackBridge.apps.renewDone') }); },
      (error: unknown) => {
        setRenewing(false);
        toast({ kind: 'error', message: fmt(t, 'slackBridge.apps.renewFailed', { error: errorText(t, error, 'apps') }) });
      },
    );
  };

  const appCreated = (bot: SlackBridgeBot, result: SlackBridgeAppResult) => {
    setCreatedApps(current => ({ ...current, [bot.botId]: { ...result, action: 'create' } }));
    toast({ kind: 'success', message: fmt(t, 'slackBridge.appCreated.toastCreated', { bot: botName(bot), app: result.appId }) });
  };

  const createApp = (bot: SlackBridgeBot) => {
    if (creatingFor) return;
    setCreatingFor(bot.botId);
    createSlackBridgeBotApp(dispatch, bot.botId).then(
      result => {
        setCreatingFor(null);
        appCreated(bot, result);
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
    setUp: bot => setDialog({ kind: 'setUp', bot }),
    finishAgain: (bot, { appId, turnOn }) => finish(bot, appId, turnOn, true),
    dismissUnfinished: bot => setUnfinishedFor(bot.botId, null),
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
  const sharedMore = useMenuButton(() => [
    { id: 'manifest', label: t('slackBridge.menu.manifest'), icon: Copy, onSelect: () => copyManifest(loadSlackBridgePrimaryManifest) },
    { id: 'replace', label: t('slackBridge.channels.replace'), icon: KeyRound, onSelect: () => setDialog({ kind: 'shared' }) },
  ], { label: fmt(t, 'slackBridge.action.more', { name: t('slackBridge.channels.shared') }), align: 'end' });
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
    const problem = problems[key];
    return (
      <Row
        data-testid={`sb-reaction-${key}`}
        label={label}
        help={problem ? <FieldError>{problem}</FieldError> : help}
        helpId={helpId}
        control={(
          <>
            <Input
              code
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
            <Switch checked={value.on} label={label} disabled={saving} onCheckedChange={on => setReaction(key, { on })} data-testid={`sb-reaction-${key}-switch`} />
          </>
        )}
      />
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

  const attention = status.bots.filter(bot => normalizeState(bot.connectionState) === 'error').length;
  const channelProblems = Object.values(problems.channels);
  const needs: Record<BridgePart, number> = {
    overview: [problems.owner ?? ownerError, problems.thinking, problems.done].filter(Boolean).length,
    bots: attention,
    channels: channelProblems.length + lost.length + (status.syncErrorCode && !status.syncing ? 1 : 0) + (primaryState === 'error' ? 1 : 0),
  };
  // Why Save waits, when that stands in a part that isn't open.
  const elsewhere = part !== 'overview' && needs.overview > 0 ? { part: 'overview' as const, why: problems.owner ?? ownerError ?? problems.thinking ?? problems.done }
    : part !== 'channels' && channelProblems.length > 0 ? { part: 'channels' as const, why: channelProblems[0] }
    : null;

  const overview = (
    <>
      <Section about={t('slackBridge.subtitle')}>
        <Row data-testid="sb-bridge-card" data-state={summary.look}
             label={<span data-testid="sb-bridge-title">{summary.title}</span>}
             help={<span data-testid="sb-bridge-summary">{summary.summary}</span>} />
      </Section>

      {firstRun && (
        <Section title={t('slackBridge.start.label')} data-testid="sb-get-started">
          {[1, 2, 3].map(n => (
            <Row key={n} leading={<StepMark n={n} />} label={t(`slackBridge.start.${n}.title`)} help={t(`slackBridge.start.${n}.body`)}
                 control={n === 2 && <Button size="sm" onClick={() => setPart('bots')} data-testid="sb-start-bots">{t('slackBridge.start.showBots')}</Button>} />
          ))}
        </Section>
      )}

      <Section title={t('slackBridge.owner.caption')}>
        <Row
          label={t('slackBridge.owner.label')}
          htmlFor={ids.owner}
          help={problems.owner || ownerError ? <FieldError>{ownerError ?? problems.owner}</FieldError> : t('slackBridge.owner.hint')}
          helpId={ids.ownerHelp}
          control={(
            <Input
              id={ids.owner}
              code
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
          )}
        />
        <Row
          id="settings-control-slackBridge.ownerToken"
          data-testid="sb-owner-token-row"
          data-stored={status.hasUserToken ? 'yes' : 'no'}
          label={<>{t('slackBridge.ownerToken.label')} <span className="slb-optional">{t('slackBridge.field.optional')}</span></>}
          help={t('slackBridge.ownerToken.hint')}
          control={(
            <>
              <Status state={status.hasUserToken ? 'ready' : 'off'} data-testid="sb-owner-token-state">
                {t(status.hasUserToken ? 'slackBridge.credential.stored' : 'slackBridge.credential.notSet')}
              </Status>
              <Button size="sm" onClick={() => setDialog({ kind: 'ownerToken', replacing: !!status.hasUserToken })} data-testid="sb-owner-token-set">
                {t(status.hasUserToken ? 'slackBridge.credential.replace' : 'slackBridge.credential.set')}
              </Button>
              {status.hasUserToken && (
                <Button size="sm" variant="danger-soft" onClick={() => setDialog({ kind: 'clearOwner' })} data-testid="sb-owner-token-clear">
                  {t('slackBridge.credential.clear')}
                </Button>
              )}
            </>
          )}
        />
      </Section>

      <Section title={t('slackBridge.reactions.caption')} data-testid="sb-reactions">
        {reactionRow('thinking')}
        {reactionRow('done')}
      </Section>
    </>
  );

  const bots = (
    <>
      <Section about={t('slackBridge.bots.note')} foot={<span data-testid="sb-messages-mode">{t('slackBridge.bots.messagesMode')}</span>} data-testid="sb-bots">
        {status.bots.length === 0 ? (
          <Row data-testid="sb-bots-empty" label={t('slackBridge.bots.empty.title')} help={t('slackBridge.bots.empty.body')}
               control={<Button size="sm" onClick={() => openBots(app)} data-testid="sb-open-bots">{t('slackBridge.bots.empty.action')}</Button>} />
        ) : status.bots.map(bot => (
          <BotRow key={bot.botId} t={t} bot={bot} ownerSlackUserId={status.ownerSlackUserId} dispatch={dispatch} actions={botActions}
            canManageApps={manage} created={createdApps[bot.botId] ?? null} creating={creatingFor === bot.botId}
            onboarding={!!token} unfinished={unfinished[bot.botId] ?? null} />
        ))}
      </Section>

      <Section title={t('slackBridge.apps.caption')} id="settings-control-slackBridge.appManagement" data-testid="sb-apps"
               foot={<span data-testid="sb-apps-manual">{t(token ? (manage ? 'slackBridge.apps.withPairNow' : 'slackBridge.apps.manualNow') : manage ? 'slackBridge.apps.withPair' : 'slackBridge.apps.manual')}</span>}>
        <Row
          data-testid="sb-app-tokens-row"
          data-pair={pair}
          label={<>{t('slackBridge.apps.pairLabel')} <span className="slb-optional">{t('slackBridge.field.optional')}</span></>}
          help={token?.configured ? pairLine(t, token) : t(pair === 'partial' ? 'slackBridge.apps.pairPartial' : 'slackBridge.apps.pairHint')}
          control={(
            <>
              <Status state={pair === 'saved' ? 'ready' : pair === 'partial' ? 'failed' : 'off'} data-testid="sb-app-tokens-state">
                {t(pair === 'saved' ? 'slackBridge.credential.stored' : pair === 'partial' ? 'slackBridge.credential.incomplete' : 'slackBridge.credential.notSet')}
              </Status>
              {token?.configured && (
                <Button size="sm" busy={renewing} onClick={renewPair} data-testid="sb-app-tokens-renew">{t('slackBridge.apps.renew')}</Button>
              )}
              <Button size="sm" onClick={() => setDialog({ kind: 'appTokens', replacing: pair !== 'none' })} data-testid="sb-app-tokens-set">
                {t(pair === 'none' ? 'slackBridge.credential.set' : 'slackBridge.credential.replace')}
              </Button>
              {pair !== 'none' && (
                <Button size="sm" variant="danger-soft" onClick={() => setDialog({ kind: 'clearPair' })} data-testid="sb-app-tokens-clear">
                  {t('slackBridge.credential.clear')}
                </Button>
              )}
            </>
          )}
        />
      </Section>
    </>
  );

  const channels = (
    <>
      <Section id="settings-control-slackBridge.channels" data-testid="sb-channels" about={<span data-testid="sb-channels-explain">{t('slackBridge.channels.explain')}</span>}>
        <Row
          data-testid="sb-sync-row"
          data-phase={sync.phase}
          label={t('slackBridge.sync.title')}
          help={<span data-testid="sb-sync-summary">{syncBusy && sync.phase !== 'syncing' ? t('slackBridge.sync.syncing') : sync.text}</span>}
          control={(
            <Button size="sm" icon={<RefreshCw />} busy={syncBusy} onClick={syncNow} disabled={!status.running}
              aria-busy={syncBusy || undefined} {...tip(!status.running ? t('slackBridge.sync.needsBridge') : undefined)} data-testid="sb-sync-now">
              {syncBusy ? t('slackBridge.sync.syncingShort') : t('slackBridge.sync.now')}
            </Button>
          )}
        />
        {status.syncErrorCode && !status.syncing && (
          <Note tone="warn" title={t(syncErrorLeadKey(status.syncErrorCode))} testId="sb-sync-error">
            <span className="mono">{status.syncErrorCode}</span>
            <span>{t('slackBridge.sync.errorFollow')}</span>
          </Note>
        )}
      </Section>

      {lost.length > 0 && (
        <Section title={t('slackBridge.lost.title')} about={t('slackBridge.lost.body')} data-testid="sb-undelivered"
                 foot={!!status.undeliveredMore && <span data-testid="sb-undelivered-more">{plural(t, 'slackBridge.lost.more', status.undeliveredMore)}</span>}>
          <div role="list">
            {lost.map(line => (
              <Row key={line.id} role="listitem" data-testid={`sb-undelivered-${line.id}`} label={line.title} help={line.detail} control={line.open && app.openConversation && (
                <Button size="sm" onClick={() => app.openConversation?.(line.open!)} aria-label={fmt(t, 'slackBridge.lost.openNamed', { name: line.title })}
                  data-testid={`sb-undelivered-open-${line.id}`}>
                  {t('slackBridge.lost.open')}
                </Button>
              )} />
            ))}
          </div>
        </Section>
      )}

      <Section title={t('slackBridge.channels.relayed')} about={t('slackBridge.channels.dmNote')} data-testid="sb-relayed">
        {relayed.length === 0 && draft.added.length === 0 && (
          <Row leading={<Hash aria-hidden />} label={t('slackBridge.channels.emptyTitle')} help={t('slackBridge.channels.emptyBody')} data-testid="sb-channels-empty" />
        )}
        {relayed.map(mapping => {
          const name = channelName(mapping);
          return (
            <Row
              key={mapping.gianConvId}
              data-testid={`sb-channel-${mapping.gianConvId}`}
              data-relay={relay}
              leading={<Hash aria-hidden />}
              label={name}
              help={(
                <>
                  {t('slackBridge.channels.slackLabel')} <span className="mono">{mapping.slackChannelId}</span>
                  {' · '}{t('slackBridge.channels.gianLabel')} <span className="mono">{mapping.gianConvId}</span>
                </>
              )}
              control={(
                <>
                  <Status state={relay === 'relaying' ? 'ready' : 'paused'} data-testid={`sb-channel-state-${mapping.gianConvId}`}>
                    {t(relay === 'relaying' ? 'slackBridge.channels.relaying' : 'slackBridge.channels.paused')}
                  </Status>
                  <Button size="sm" onClick={() => setDialog({ kind: 'stop', gianConvId: mapping.gianConvId, name })} disabled={saving}
                    data-testid={`sb-channel-stop-${mapping.gianConvId}`}>
                    {t('slackBridge.channels.stop')}
                  </Button>
                </>
              )}
            />
          );
        })}
        {draft.added.map(row => (
          <MapRow key={row.gianConvId} t={t} name={channelName(row)} value={row.slackChannelId} problem={problems.channels[row.gianConvId]} disabled={saving}
            testId={`sb-map-${row.gianConvId}`}
            onChange={next => setDraft(current => ({ ...current, added: current.added.map(item => (item.gianConvId === row.gianConvId ? { ...item, slackChannelId: next } : item)) }))}
            onRemove={() => setDraft(current => ({ ...current, added: current.added.filter(item => item.gianConvId !== row.gianConvId) }))} />
        ))}
        <div className="ui-section-acts">
          <Button size="sm" icon={<Plus />} onClick={() => setDialog({ kind: 'relay' })} disabled={saving} data-testid="sb-relay-open">
            {t('slackBridge.channels.add')}
          </Button>
        </div>
      </Section>

      {/* The shared app of 0.8.2, only while it is in use. */}
      {showLegacy && (
        <Section title={t('slackBridge.legacy.caption')} about={t('slackBridge.legacy.note')} data-testid="sb-legacy">
          <Row
            data-testid="sb-shared-row"
            data-state={primaryState}
            label={t('slackBridge.channels.shared')}
            help={shared ? sharedTokensLine(t, primary) : t('slackBridge.channels.sharedHintOff')}
            control={(
              <>
                <BotState state={primaryState} t={t} />
                {!shared ? (
                  <Button size="sm" onClick={() => setDialog({ kind: 'shared' })} data-testid="sb-shared-setup">{t('slackBridge.channels.setUp')}</Button>
                ) : (
                  <>
                    <Button size="sm" busy={sharedTesting} onClick={testShared} data-testid="sb-shared-test-button">
                      {sharedTesting ? t('slackBridge.action.testing') : t('slackBridge.action.test')}
                    </Button>
                    <IconButton size="sm" label={fmt(t, 'slackBridge.action.more', { name: t('slackBridge.channels.shared') })}
                      icon={<MoreHorizontal />} {...sharedMore.button} data-testid="sb-shared-more" />
                    {sharedMore.menu}
                  </>
                )}
              </>
            )}
          >
            {sharedNote && <div aria-live="polite">{sharedNote}</div>}
          </Row>
          <Row
            data-testid="sb-auto-row"
            label={t('slackBridge.channels.auto')}
            help={autoAllowed ? t('slackBridge.channels.autoHint') : t('slackBridge.channels.autoNeedsShared')}
            helpId={ids.autoHelp}
            off={!autoAllowed}
            control={(
              <Switch
                checked={draft.auto}
                label={t('slackBridge.channels.auto')}
                disabled={!autoAllowed || saving}
                aria-disabled={!autoAllowed || undefined}
                aria-describedby={ids.autoHelp}
                onCheckedChange={auto => setDraft(current => ({ ...current, auto }))}
                data-testid="sb-auto-switch"
              />
            )}
          />
        </Section>
      )}
    </>
  );

  return (
    <div className="page-entry" id="settings-section-slackBridge" data-testid="slack-bridge-page" aria-busy={saving || undefined}>
      <div className="sr-only" aria-live="polite" data-testid="sb-announce">{announcement}</div>
      <ContentHead
        title={t('slackBridge.title')}
        actions={(
          <span className="content-head-switch">
            <span aria-hidden>{t('agents.detail.enabled')}</span>
            <Switch checked={enabled} label={t('slackBridge.bridge.switch')} onCheckedChange={toggle} data-testid="sb-bridge-switch" />
          </span>
        )}
      >
        <Status state={summary.look} as="chip" data-testid="sb-bridge-state">{summary.word}</Status>
      </ContentHead>
      <ContentTabs label={t('slackBridge.parts')} active={part} onSelect={setPart} items={PARTS.map(item => ({ ...item, label: t(item.label), needs: needs[item.key] }))} />
      <PageBody key={part}>{part === 'bots' ? bots : part === 'channels' ? channels : overview}</PageBody>

      {(dirty || save.kind === 'failed') && (
        <SaveBar label={t('slackBridge.save.unsaved')} testId="sb-savebar" state={save.kind} actions={(
          <>
            <Button size="sm" onClick={discard} disabled={saving} data-testid="sb-save-discard">{t('slackBridge.save.discard')}</Button>
            <Button size="sm" variant="primary" busy={saving} onClick={doSave} disabled={!canSave} icon={save.kind === 'failed' ? <RefreshCw /> : undefined} data-testid="sb-save">
              {saving ? t('slackBridge.save.saving') : save.kind === 'failed' ? t('slackBridge.save.retry') : t('slackBridge.save.save')}
            </Button>
          </>
        )}>
          {saving ? <><Spinner />{t('slackBridge.save.saving')}</>
            : save.kind === 'failed' ? <Status state="failed" role="alert">{save.text}</Status>
            : <Status state="changed">{t('slackBridge.save.unsaved')}</Status>}
          {save.kind !== 'failed' && <span data-testid="sb-savebar-summary">{changesSummary(t, changes)}</span>}
          {elsewhere && !saving && (
            <Button size="sm" variant="ghost" onClick={() => setPart(elsewhere.part)} data-testid="sb-savebar-where">
              {fmt(t, 'slackBridge.save.where', { part: t(PARTS.find(item => item.key === elsewhere.part)!.label), why: elsewhere.why ?? '' })}
            </Button>
          )}
        </SaveBar>
      )}

      {/* Dialogs */}
      {dialog?.kind === 'setUp' && (
        <SetUpDialog
          t={t}
          bot={dialog.bot}
          pairSaved={manage}
          dispatch={dispatch}
          onClose={() => setDialog(null)}
          onPair={() => setDialog({ kind: 'appTokens', replacing: pair !== 'none', then: dialog.bot })}
          onCreated={result => { const bot = dialog.bot; setDialog(null); appCreated(bot, result); }}
          onByHand={() => setDialog({ kind: 'connect', bot: dialog.bot })}
        />
      )}
      {dialog?.kind === 'connect' && (
        <ConnectDialog
          t={t}
          bot={dialog.bot}
          ownerSet={!!status.ownerSlackUserId}
          secretBackend={status.secretBackend}
          dispatch={dispatch}
          {...(dialog.app ? { startAtTokens: true, appId: dialog.app.appId } : {})}
          askToTurnOn={!!token && !status.enabled}
          onClose={() => setDialog(null)}
          onDone={outcome => {
            setDialog(null);
            if (outcome.kind === 'connected' && outcome.result) {
              forgetCreated(dialog.bot.botId);
              applyBot(outcome.result.bot);
              // With the app's ID the Host can say whether it is really connected.
              if (token && outcome.appId && (status.enabled || outcome.turnOn)) { finish(dialog.bot, outcome.appId, !!outcome.turnOn); return; }
              if (outcome.turnOn) toggle(true);
              toast({ kind: 'success', message: fmt(t, token && !status.enabled && !outcome.turnOn ? 'slackBridge.finish.savedOff' : 'slackBridge.connect.done', { bot: botName(dialog.bot) }) });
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
          clear={async () => replace(await saveSlackBridgeOwnerToken(dispatch, ''))}
          onClose={() => setDialog(null)}
          onCleared={() => { setDialog(null); toast({ kind: 'success', message: t('slackBridge.ownerToken.cleared') }); }}
        />
      )}
      {dialog?.kind === 'appTokens' && (
        <AppTokensDialog
          t={t}
          replacing={dialog.replacing}
          secretBackend={status.secretBackend}
          save={savePair}
          onClose={() => setDialog(dialog.then ? { kind: 'setUp', bot: dialog.then } : null)}
          onSaved={() => { setDialog(dialog.then ? { kind: 'setUp', bot: dialog.then } : null); toast({ kind: 'success', message: t('slackBridge.apps.saved') }); }}
        />
      )}
      {dialog?.kind === 'clearPair' && (
        <ClearCredentialDialog
          t={t}
          kind="pair"
          clear={() => savePair(null)}
          onClose={() => setDialog(null)}
          onCleared={() => { setDialog(null); toast({ kind: 'success', message: t('slackBridge.apps.cleared') }); }}
        />
      )}
      {dialog?.kind === 'updateApp' && (
        <UpdateAppDialog
          t={t}
          bot={dialog.bot}
          appId={dialog.appId}
          dispatch={dispatch}
          adds={!!token}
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
      {dirty && <HoldTab />}
    </div>
  );
}

/** A channel that is relayed once it is saved. */
function MapRow({ t, name, value, problem, disabled, testId, onChange, onRemove }: {
  t: Translate;
  name: string;
  value: string;
  problem?: string;
  disabled: boolean;
  testId: string;
  onChange: (value: string) => void;
  onRemove: () => void;
}) {
  const helpId = useId();
  return (
    <Row
      data-testid={testId}
      leading={<Hash aria-hidden />}
      label={name}
      help={problem ? <FieldError>{problem}</FieldError> : t('slackBridge.channels.notSaved')}
      helpId={helpId}
      control={(
        <>
          <Input
            code
            aria-label={`${t('slackBridge.channels.slackId')} · #${name}`}
            aria-invalid={problem ? true : undefined}
            aria-describedby={helpId}
            value={value}
            spellCheck={false}
            autoComplete="off"
            disabled={disabled}
            onChange={event => onChange(event.target.value)}
          />
          <IconButton size="sm" label={fmt(t, 'slackBridge.channels.remove', { channel: name })} icon={<X />} onClick={onRemove} disabled={disabled} data-testid={`${testId}-remove`} />
        </>
      )}
    />
  );
}
