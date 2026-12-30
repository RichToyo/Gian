/**
 * Settings › Conversations › Slack Bridge (v0.8.2, 0.8.3; contract in
 * docs/releases/0.8.3/slack-bridge-contract.md): one header with the bridge's
 * state and its switch, which applies at once, and three parts under it.
 *
 * Overview: what the bridge does now, the first steps, the reactions. Bots: the
 * Workspace setup card (v0.8.6), done once, and under it each bot's own Slack
 * app, created through the manifest API when the app configuration tokens are
 * saved, or by hand from the manifest. Channels: discovery across Macs and what
 * is relayed. A Host with onboarding (v0.8.5) helps to connect a bot: one
 * dialog has the three ways.
 *
 * Reactions and new relays wait for Save, in a bar under every part; Workspace
 * setup, Connect, Replace tokens, Update / Delete Slack app and Disconnect
 * apply at once.
 * Tokens never enter this page's state: they live in their dialog's inputs
 * until the request is sent, and the page only reads the Host's presence flags.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Bot, Hash, LayoutGrid, Plus, RefreshCw, Waypoints, X } from 'lucide-react';
import {
  loadSlackBridgeManifest,
  SlackBridgeRequestError,
  type SlackAppDiff,
  type SlackBridgeAppResult,
  type SlackBridgeAppTokens,
  type SlackBridgeBot,
  type SlackBridgeLocalChannel,
  type SlackBridgeStatus,
} from '../../api.js';
import { useBots } from '../../bots/bots-store.js';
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
  setSlackBridgeEnabled,
  updateSlackBridgeBotApp,
} from '../../operations/slack-bridge.js';
import {
  Button, ContentHead, ContentTabs, EmptyLine, EmptyState, FieldError, IconButton, Input, PageBody, Row, SaveBar, Section, Spinner, Status, StepMark, Switch, tip,
  type ContentTab,
} from '../../ui/index.js';
import { HoldTab } from '../../workbench/dirty-tabs.js';
import { useKeptState } from '../../workbench/kept-state.js';
import type { SettingsPageProps } from '../registry.js';
import { BRIDGE_PART, openBots, useSlackBridgeApp, type BridgePart } from '../slack-bridge/app-bridge.js';
import { BotRow, type BotRowActions, type Unfinished } from '../slack-bridge/BotRow.js';
import { ConnectDialog } from '../slack-bridge/ConnectDialog.js';
import { AppTokensDialog, ClearDialog } from '../slack-bridge/CredentialDialogs.js';
import { DeleteAppDialog, DeleteLeftAppDialog, StopRelayDialog, UpdateAppDialog, type CreatedApp } from '../slack-bridge/AppDialogs.js';
import { syncErrorLeadKey } from '../slack-bridge/error-copy.js';
import { errorText, fmt, plural, type Translate } from '../slack-bridge/copy.js';
import { DisconnectDialog } from '../slack-bridge/DisconnectDialog.js';
import { pairLine, SetUpDialog, useSlackConfigToken } from '../slack-bridge/onboarding.js';
import { Note } from '../slack-bridge/parts.js';
import { RelayChannelDialog } from '../slack-bridge/RelayChannelDialog.js';
import { ReplaceTokensDialog } from '../slack-bridge/ReplaceTokensDialog.js';
import { wantsSomebody } from '../slack-bridge/setup-model.js';
import { useWorkspaceSetup, WorkspaceSetupCard } from '../slack-bridge/WorkspaceSetup.js';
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
import { SlackTroubleNote, some, troublesOf } from '../slack-bridge/SlackTroubleNote.js';
import { noteSlackStatus, useSlackWatch } from '../slack-bridge/slack-watch.js';
import {
  botName,
  bridgeSummary,
  canManageApps,
  channelName,
  chipFor,
  isConfigured,
  isLeftOver,
  managementPair,
  normalizeState,
  relayedMappings,
  relayState,
  sharedConfigured,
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
  | { kind: 'relay' }
  /** `then`: the bot whose dialog asked for them, and comes back after. */
  | { kind: 'appTokens'; replacing: boolean; then?: SlackBridgeBot }
  | { kind: 'clearPair' }
  | { kind: 'updateApp'; bot: SlackBridgeBot; appId: string; diff?: SlackAppDiff }
  | { kind: 'deleteApp'; bot: SlackBridgeBot; appId: string }
  | { kind: 'deleteLeftApp'; bot: SlackBridgeBot }
  | { kind: 'stop'; gianConvId: string; name: string };

type SaveState = { kind: 'idle' } | { kind: 'saving' } | { kind: 'failed'; text: string };

const withColons = (code: string) => (code ? `:${stripColons(code)}:` : '');

function SlackBridgeForm({ t, status, replace, refresh, markSyncing }: {
  t: Translate;
  status: SlackBridgeStatus;
  replace: (status: SlackBridgeStatus) => void;
  refresh: () => Promise<SlackBridgeStatus | null>;
  markSyncing: () => void;
}) {
  const dispatch = useOperationDispatchOptional();
  const app = useSlackBridgeApp();
  const [part, setPart] = useKeptState<BridgePart>(BRIDGE_PART, 'overview');
  const ids = { thinkingHelp: useId(), doneHelp: useId() };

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
  const [focused, setFocused] = useState<'thinking' | 'done' | null>(null);
  const saving = save.kind === 'saving';
  const dirty = changes.any;

  const [pendingEnabled, setPendingEnabled] = useState<boolean | null>(null);
  const [dialog, setDialog] = useState<DialogState | null>(null);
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
  const workspace = useWorkspaceSetup(status, token);
  const { setup } = workspace;

  const enabled = pendingEnabled ?? status.enabled;
  const summary = bridgeSummary(t, { ...status, enabled });
  const firstRun = !status.enabled && !status.bots.some(isConfigured) && !sharedConfigured(status.primaryApp);
  const relayed = relayedMappings(status);
  const addedIds = new Set(draft.added.map(row => row.gianConvId));
  const unmapped = status.unmappedLocalChannels.filter(channel => !addedIds.has(channel.gianConvId));
  const manage = token ? token.configured : canManageApps(status);
  const pair = manage ? 'saved' : managementPair(status) === 'partial' ? 'partial' : 'none';
  const sync = syncSummary(t, status);
  const lost = undeliveredLines(t, status);
  const relay = relayState(status);
  // v0.8.6: each change that Slack refused stands once on this page: at its bot,
  // or with the channels.
  useSlackWatch();
  useEffect(() => { noteSlackStatus(status); }, [status]);
  const here = useBots();
  const troubles = troublesOf(t, status);
  const channelTroubles = some(troubles.filter(({ at }) => at.kind !== 'bot'));
  const leftOver = status.bots.filter(bot => isLeftOver(status, bot, here));
  const showSetup = () => { setPart('bots'); requestAnimationFrame(() => document.getElementById('settings-control-slackBridge.workspace')?.scrollIntoView({ block: 'start' })); };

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
    saveSlackBridgeConfig(dispatch, savePatch(status, draft)).then(
      answer => {
        base.current = answer;
        setDraft(draftFrom(answer));
        setSave({ kind: 'idle' });
        replace(answer);
      },
      (error: unknown) => setSave({ kind: 'failed', text: fmt(t, 'slackBridge.save.failed', { error: errorText(t, error) }) }),
    );
  }, [canSave, dispatch, draft, replace, status, t]);
  const discard = useCallback(() => {
    setDraft(draftFrom(status));
    setSave({ kind: 'idle' });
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
    updateApp: (bot, appId, diff) => setDialog({ kind: 'updateApp', bot, appId, ...(diff ? { diff } : {}) }),
    deleteApp: (bot, appId) => setDialog({ kind: 'deleteApp', bot, appId }),
    connectCreated: (bot, created) => setDialog({ kind: 'connect', bot, app: created }),
    dismissCreated: bot => forgetCreated(bot.botId),
    setUp: bot => setDialog({ kind: 'setUp', bot }),
    finishAgain: (bot, { appId, turnOn }) => finish(bot, appId, turnOn, true),
    dismissUnfinished: bot => setUnfinishedFor(bot.botId, null),
    deleteLeftApp: bot => setDialog({ kind: 'deleteLeftApp', bot }),
    setup: showSetup,
  };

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

  const syncBusy = syncRequesting || status.syncing === true;

  const attention = status.bots.filter(bot => normalizeState(bot.connectionState) === 'error').length;
  const channelProblems = Object.values(problems.channels);
  const needs: Record<BridgePart, number> = {
    overview: [problems.thinking, problems.done].filter(Boolean).length,
    bots: attention + leftOver.length + (wantsSomebody(setup.phase) ? 1 : 0) + status.bots.filter(bot => !leftOver.includes(bot) && troubles.some(({ at }) => at.kind === 'bot' && at.id === bot.botId)).length,
    channels: channelProblems.length + lost.length + (status.syncErrorCode && !status.syncing ? 1 : 0) + (channelTroubles?.length ?? 0),
  };
  // Why Save waits, when that stands in a part that isn't open.
  const elsewhere = part !== 'overview' && needs.overview > 0 ? { part: 'overview' as const, why: problems.thinking ?? problems.done }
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
          <Row leading={<StepMark n={1} />} label={t(setup.manages ? 'slackBridge.start.setup.title' : 'slackBridge.start.1.title')} help={t(setup.manages ? 'slackBridge.start.setup.body' : 'slackBridge.start.1.body')}
               control={<Button size="sm" onClick={() => setPart('bots')} data-testid="sb-start-setup">{t('slackBridge.start.showSetup')}</Button>} />
          <Row leading={<StepMark n={2} />} label={t('slackBridge.start.2.title')} help={t('slackBridge.start.2.body')}
               control={<Button size="sm" onClick={() => setPart('bots')} data-testid="sb-start-bots">{t('slackBridge.start.showBots')}</Button>} />
          <Row leading={<StepMark n={3} />} label={t('slackBridge.start.3.title')} help={t('slackBridge.start.3.body')} />
        </Section>
      )}

      <Section title={t('slackBridge.reactions.caption')} data-testid="sb-reactions">
        {reactionRow('thinking')}
        {reactionRow('done')}
      </Section>
    </>
  );

  const bots = (
    <>
      <WorkspaceSetupCard t={t} model={workspace} status={status} pair={token} renewing={renewing} dispatch={dispatch} replace={replace} refresh={refresh}
        onPair={() => setDialog({ kind: 'appTokens', replacing: pair !== 'none' })} onRenewPair={renewPair} onClearPair={() => setDialog({ kind: 'clearPair' })} />

      <Section title={t('slackBridge.bots.title')} about={t('slackBridge.bots.note')} data-testid="sb-bots"
               foot={(
                 <>
                   {status.bots.length > 0 && <span data-testid="sb-apps-manual">{t(token ? (manage ? 'slackBridge.apps.withPairNow' : 'slackBridge.apps.manualNow') : manage ? 'slackBridge.apps.withPair' : 'slackBridge.apps.manual')} </span>}
                   <span data-testid="sb-messages-mode">{t('slackBridge.bots.messagesMode')}</span>
                 </>
               )}>
        {status.bots.length === 0 ? (
          <Row data-testid="sb-bots-empty" label={t('slackBridge.bots.empty.title')} help={t('slackBridge.bots.empty.body')}
               control={<Button size="sm" onClick={() => openBots(app)} data-testid="sb-open-bots">{t('slackBridge.bots.empty.action')}</Button>} />
        ) : status.bots.map(bot => (
          <BotRow key={bot.botId} t={t} bot={bot} ownerSlackUserId={status.ownerSlackUserId} dispatch={dispatch} actions={botActions}
            canManageApps={manage} created={createdApps[bot.botId] ?? null} creating={creatingFor === bot.botId}
            onboarding={!!token} unfinished={unfinished[bot.botId] ?? null}
            troubles={some(troubles.filter(({ at }) => at.kind === 'bot' && at.id === bot.botId))} leftOver={leftOver.includes(bot)} />
        ))}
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
        {channelTroubles && <SlackTroubleNote troubles={channelTroubles} testId="sb-channel-trouble" onSetup={showSetup} onDone={() => { void refresh(); }} />}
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

    </>
  );

  return (
    <div className="page-entry" id="settings-section-slackBridge" data-testid="slack-bridge-page" aria-busy={saving || undefined}>
      <div className="visually-hidden" aria-live="polite" data-testid="sb-announce">{announcement}</div>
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
      {dialog?.kind === 'deleteLeftApp' && (
        <DeleteLeftAppDialog
          t={t}
          bot={dialog.bot}
          dispatch={dispatch}
          onClose={() => setDialog(null)}
          onDone={() => {
            const bot = dialog.bot;
            setDialog(null);
            replace({ ...status, bots: status.bots.filter(item => item.botId !== bot.botId) });
            toast({ kind: 'success', message: fmt(t, 'slackBridge.left.done', { app: bot.slackAppId ?? '' }) });
            void refresh();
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
      {dialog?.kind === 'appTokens' && (
        <AppTokensDialog
          t={t}
          replacing={dialog.replacing}
          known={token?.configured ? pairLine(t, token) : undefined}
          secretBackend={status.secretBackend}
          save={savePair}
          onClose={() => setDialog(dialog.then ? { kind: 'setUp', bot: dialog.then } : null)}
          onSaved={() => { setDialog(dialog.then ? { kind: 'setUp', bot: dialog.then } : null); toast({ kind: 'success', message: t('slackBridge.apps.saved') }); }}
        />
      )}
      {dialog?.kind === 'clearPair' && (
        <ClearDialog
          t={t}
          thing="pair"
          title={t('slackBridge.apps.clearTitle')}
          body={t('slackBridge.apps.clearBody')}
          confirm={t('slackBridge.apps.clearConfirm')}
          context="appTokens"
          clear={() => savePair(null)}
          onClose={() => setDialog(null)}
          onCleared={() => { setDialog(null); toast({ kind: 'success', message: t('slackBridge.apps.cleared') }); }}
        />
      )}
      {dialog?.kind === 'updateApp' && (
        <UpdateAppDialog
          t={t}
          title={fmt(t, 'slackBridge.appUpdate.title', { bot: botName(dialog.bot) })}
          appId={dialog.appId}
          update={() => updateSlackBridgeBotApp(dispatch, dialog.bot.botId, dialog.appId)}
          adds={!!token}
          diff={dialog.diff}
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
