/**
 * One bot on Settings › Slack Bridge (slack-bridge.md §2, §5): its picture,
 * name, `@handle · detail`, its state, then Connect… or Test and More. What is
 * wrong with it, and what a test found, stands under its row.
 *
 * v0.8.5, where the Host helps with it: one Connect… for the three ways to do
 * it, and Check Slack app for what a bot's app lacks.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Copy, KeyRound, ListChecks, MoreHorizontal, Plug, RefreshCw, Sparkles, Stethoscope, Trash2, Unplug } from 'lucide-react';
import { SlackBridgeRequestError, type SlackAppDiff, type SlackBridgeBot, type SlackBridgeBotUpsertResult, type SlackBridgeVerification } from '../../api.js';
import { IdentityFace } from '../../identity/IdentityFace.js';
import { useBotLook } from '../../identity/looks.js';
import { bindSlackBridgeBot, checkSlackBridgeBotApp, testSlackBridgeBotConnection, type SlackBridgeDispatch } from '../../operations/slack-bridge.js';
import { Button, IconButton, Row, Status, tip, useMenuButton } from '../../ui/index.js';
import { errorText, fmt, type Translate } from './copy.js';
import { isTokenErrorCode, rowErrorLeadKey, stepErrorLeadKey } from './error-copy.js';
import { botChecks, BotState, CheckList, failureCauses, Note } from './parts.js';
import { botDetail, botDetailKind, botName, botStateLine, chipFor, isConfigured, normalizeState } from './status-model.js';
import { pickSteps } from './ConnectDialog.js';
import { AppCreatedPanel, type CreatedApp } from './AppDialogs.js';
import { AppCheckNote } from './onboarding.js';
import { SlackTroubleNote } from './SlackTroubleNote.js';
import type { SlackTrouble } from './slack-words.js';

type TestOutcome =
  | { kind: 'result'; result: SlackBridgeVerification }
  | { kind: 'error'; text: string };

/** Its tokens are saved, but it isn't known to be connected. */
export interface Unfinished {
  appId: string;
  turnOn: boolean;
  /** Why; none while it is being looked at. */
  text?: string;
  /** Only the live connection was missing: over when that is there. */
  waits?: boolean;
}

export interface BotRowActions {
  connect: (bot: SlackBridgeBot) => void;
  replace: (bot: SlackBridgeBot) => void;
  disconnect: (bot: SlackBridgeBot) => void;
  copyManifest: (bot: SlackBridgeBot) => void;
  /** The direct message's Try again answered (the page applies the bot). */
  dmRetried: (result: SlackBridgeBotUpsertResult) => void;
  /** 0.8.3 app management (only offered with the app management pair). */
  createApp?: (bot: SlackBridgeBot) => void;
  updateApp?: (bot: SlackBridgeBot, appId: string, diff?: SlackAppDiff) => void;
  deleteApp?: (bot: SlackBridgeBot, appId: string) => void;
  /** After create/update: Connect… opens on Paste tokens with the app ID. */
  connectCreated?: (bot: SlackBridgeBot, app: CreatedApp) => void;
  dismissCreated?: (bot: SlackBridgeBot) => void;
  /** v0.8.5, with onboarding: the three ways to connect it. */
  setUp?: (bot: SlackBridgeBot) => void;
  finishAgain?: (bot: SlackBridgeBot, unfinished: Unfinished) => void;
  dismissUnfinished?: (bot: SlackBridgeBot) => void;
  /** v0.8.6: the app of a bot that is deleted in Gian. */
  deleteLeftApp?: (bot: SlackBridgeBot) => void;
  /** v0.8.6: brings the Workspace setup card into view. */
  setup?: () => void;
}

export function BotRow({ t, bot, ownerSlackUserId, dispatch, actions, now, canManageApps = false, created = null, creating = false, onboarding = false, unfinished = null, troubles = null, leftOver = false }: {
  t: Translate;
  bot: SlackBridgeBot;
  ownerSlackUserId: string;
  dispatch: SlackBridgeDispatch | null;
  actions: BotRowActions;
  now?: Date;
  /** The app management pair is saved (Create / Update / Delete Slack app). */
  canManageApps?: boolean;
  /** The app this page created or updated for the bot (until dismissed). */
  created?: CreatedApp | null;
  /** Create Slack app is running for this bot. */
  creating?: boolean;
  /** This Host helps to connect a bot. */
  onboarding?: boolean;
  unfinished?: Unfinished | null;
  /** v0.8.6: a change of it that Slack refused. */
  troubles?: [SlackTrouble, ...SlackTrouble[]] | null;
  /** v0.8.6: it is deleted in Gian, and its app in Slack is still there. */
  leftOver?: boolean;
}) {
  const name = botName(bot);
  const look = useBotLook({ id: bot.botId });
  const [testing, setTesting] = useState(false);
  const [test, setTest] = useState<TestOutcome | null>(null);
  const [appCheck, setAppCheck] = useState<{ diff: SlackAppDiff; appId: string } | { text: string } | null>(null);
  const [dmBusy, setDmBusy] = useState(false);
  const [dmFailed, setDmFailed] = useState<string | null>(null);
  const state = normalizeState(bot.connectionState);
  const configured = isConfigured(bot);
  const detailKind = botDetailKind(bot, ownerSlackUserId);

  // A test result stays until dismissed or the bot's state changes (§5).
  const stateKey = `${state}|${bot.errorCode ?? ''}|${bot.connectedAt ?? ''}`;
  const lastKey = useRef(stateKey);
  useEffect(() => {
    if (lastKey.current === stateKey) return;
    lastKey.current = stateKey;
    setTest(null);
  }, [stateKey]);

  const runTest = () => {
    if (testing) return;
    setTesting(true);
    setTest(null);
    setAppCheck(null);
    testSlackBridgeBotConnection(dispatch, bot.botId).then(
      result => { setTesting(false); setTest({ kind: 'result', result }); },
      (error: unknown) => {
        setTesting(false);
        const failure = error instanceof SlackBridgeRequestError ? error : null;
        setTest({ kind: 'error', text: failure?.status === 404 ? t('slackBridge.test.noTokens') : errorText(t, error) });
      },
    );
  };

  const checkApp = (appId: string) => {
    setTest(null);
    setAppCheck(null);
    checkSlackBridgeBotApp(dispatch, bot.botId, appId).then(
      diff => setAppCheck({ diff, appId }),
      (error: unknown) => setAppCheck({ text: errorText(t, error, 'apps') }),
    );
  };

  const retryDm = () => {
    if (dmBusy) return;
    setDmBusy(true);
    setDmFailed(null);
    bindSlackBridgeBot(dispatch, bot.botId, { verify: true }).then(
      result => { setDmBusy(false); actions.dmRetried(result); },
      (error: unknown) => { setDmBusy(false); setDmFailed(errorText(t, error)); },
    );
  };

  const more = useMenuButton(() => {
    // What is left of a deleted bot: its app, and its tokens here.
    if (leftOver) return [{ id: 'disconnect', label: t('slackBridge.menu.disconnect'), icon: Unplug, danger: true, onSelect: () => actions.disconnect(bot) }];
    const appId = bot.slackAppId ?? created?.appId;
    const manage = canManageApps && !!appId;
    return [
      { id: 'test', label: t('slackBridge.menu.test'), icon: Stethoscope, onSelect: runTest },
      { id: 'manifest', label: t('slackBridge.menu.manifest'), icon: Copy, onSelect: () => actions.copyManifest(bot) },
      ...(manage && onboarding ? [{ id: 'check-app', label: t('slackBridge.menu.checkApp'), icon: ListChecks, onSelect: () => checkApp(appId!) }] : []),
      ...(manage && actions.updateApp ? [{ id: 'update-app', label: t('slackBridge.menu.updateApp'), icon: RefreshCw, onSelect: () => actions.updateApp!(bot, appId!) }] : []),
      { id: 'replace', label: t('slackBridge.menu.replace'), icon: KeyRound, onSelect: () => actions.replace(bot) },
      { kind: 'separator', id: 'sep' },
      { id: 'disconnect', label: t('slackBridge.menu.disconnect'), icon: Unplug, danger: true, onSelect: () => actions.disconnect(bot) },
      ...(manage && actions.deleteApp ? [{ id: 'delete-app', label: t('slackBridge.menu.deleteApp'), icon: Trash2, danger: true, onSelect: () => actions.deleteApp!(bot, appId!) }] : []),
    ];
  }, { label: fmt(t, 'slackBridge.action.more', { name }), align: 'end' });

  const word = t(chipFor(state).labelKey);
  const accessibleName = `${name}, ${word}, ${botDetail(t, bot, ownerSlackUserId, now)}`;

  let note: ReactNode = null;
  if (test?.kind === 'result') {
    const result = test.result;
    note = result.ok ? (
      <Note tone="ok" title={t('slackBridge.test.ok')} onDismiss={() => setTest(null)} dismissLabel={t('slackBridge.common.dismiss')} testId={`sb-bot-test-${bot.botId}`}>
        <CheckList items={botChecks(t, result, bot.handle ?? name)} />
      </Note>
    ) : (
      <Note
        tone="err"
        title={t('slackBridge.test.fail')}
        testId={`sb-bot-test-${bot.botId}`}
        onDismiss={() => setTest(null)}
        dismissLabel={t('slackBridge.common.dismiss')}
        action={<Button size="sm" onClick={() => actions.replace(bot)}>{t('slackBridge.menu.replace')}</Button>}
      >
        <CheckList items={botChecks(t, result, bot.handle ?? name)} />
        <span>{[...failureCauses(t, pickSteps(result)), t('slackBridge.test.unchanged')].join(' ')}</span>
      </Note>
    );
  } else if (test?.kind === 'error') {
    note = (
      <Note tone="err" title={t('slackBridge.test.fail')} onDismiss={() => setTest(null)} dismissLabel={t('slackBridge.common.dismiss')} testId={`sb-bot-test-${bot.botId}`}>
        <span>{test.text}</span>
      </Note>
    );
  } else if (appCheck) {
    const clear = () => setAppCheck(null);
    note = 'text' in appCheck ? (
      <Note tone="err" title={t('slackBridge.appCheck.failed')} onDismiss={clear} dismissLabel={t('slackBridge.common.dismiss')} testId={`sb-app-check-${bot.botId}`}>
        <span>{appCheck.text}</span>
      </Note>
    ) : (
      <AppCheckNote t={t} bot={bot} diff={appCheck.diff} onDismiss={clear} onUpdate={() => { clear(); actions.updateApp?.(bot, appCheck.appId, appCheck.diff); }} />
    );
  } else if (unfinished) {
    note = (
      <Note
        tone="warn"
        title={fmt(t, state === 'connected' ? 'slackBridge.finish.titleLive' : 'slackBridge.finish.title', { bot: name })}
        testId={`sb-unfinished-${bot.botId}`}
        onDismiss={() => actions.dismissUnfinished?.(bot)}
        dismissLabel={t('slackBridge.common.dismiss')}
        action={<Button size="sm" busy={!unfinished.text} onClick={() => actions.finishAgain?.(bot, unfinished)} data-testid={`sb-finish-again-${bot.botId}`}>{t('slackBridge.finish.again')}</Button>}
      >
        <span>{unfinished.text ?? t('slackBridge.finish.looking')}</span>
      </Note>
    );
  } else if (state === 'error') {
    const token = isTokenErrorCode(bot.errorCode);
    note = (
      <Note
        tone="err"
        title={t(rowErrorLeadKey(bot.errorCode))}
        testId={`sb-bot-error-${bot.botId}`}
        action={token ? <Button size="sm" onClick={() => actions.replace(bot)}>{t('slackBridge.menu.replace')}</Button> : undefined}
      >
        {bot.lastError && <span className="mono">{bot.lastError}</span>}
        <span>{token ? `${t('slackBridge.error.retry')} ${t('slackBridge.error.replaceHint')}` : t('slackBridge.error.retry')}</span>
      </Note>
    );
  } else if (detailKind === 'dmError') {
    note = (
      <Note
        tone="warn"
        title={t(stepErrorLeadKey('dmOpen', bot.dmErrorCode))}
        testId={`sb-bot-dm-${bot.botId}`}
        action={(
          <Button size="sm" onClick={retryDm} data-testid={`sb-bot-dm-retry-${bot.botId}`} busy={dmBusy}>
            {t('slackBridge.dm.retry')}
          </Button>
        )}
      >
        {bot.dmError && <span className="mono">{bot.dmError}</span>}
        <span>{dmFailed ?? t('slackBridge.dm.body')}</span>
      </Note>
    );
  }

  if (leftOver) {
    const app = bot.slackAppId ?? '';
    return (
      <Row
        role="group"
        aria-label={fmt(t, 'slackBridge.left.label', { name })}
        data-testid={`sb-bot-${bot.botId}`}
        data-state="left"
        leading={<span aria-hidden><IdentityFace name={name} look={look} size={20} shape="tile" /></span>}
        label={name}
        help={[fmt(t, 'slackBridge.left.help', { app }), troubles?.[0].why].filter(Boolean).join(' ')}
        control={(
          <>
            <Status state="needs">{t('slackBridge.left.state')}</Status>
            <Button size="sm" variant="danger-soft" onClick={() => actions.deleteLeftApp?.(bot)} disabled={!canManageApps}
                    {...tip(canManageApps ? undefined : t('slackBridge.error.request.needPair'))} data-testid={`sb-left-delete-${bot.botId}`}>{t('slackBridge.left.delete')}</Button>
            <IconButton size="sm" label={fmt(t, 'slackBridge.action.more', { name })} icon={<MoreHorizontal />} {...more.button} data-testid={`sb-bot-more-${bot.botId}`} />
            {more.menu}
          </>
        )}
      />
    );
  }

  return (
    <Row
      role="group"
      aria-label={accessibleName}
      data-testid={`sb-bot-${bot.botId}`}
      data-state={state}
      leading={<span aria-hidden><IdentityFace name={name} look={look} size={20} shape="tile" /></span>}
      label={name}
      help={botStateLine(t, bot, ownerSlackUserId, now)}
      control={(
        <>
          <BotState state={state} t={t} />
          {!configured && onboarding ? (
            <Button size="sm" icon={<Plug />} onClick={() => (created ? actions.connectCreated?.(bot, created) : actions.setUp?.(bot))} data-testid={`sb-bot-connect-${bot.botId}`}>
              {t('slackBridge.action.connect')}
            </Button>
          ) : !configured ? (
            <>
              {canManageApps && actions.createApp && !created && (
                <Button size="sm" icon={<Sparkles />} busy={creating} onClick={() => actions.createApp!(bot)}
                  aria-busy={creating || undefined} data-testid={`sb-bot-create-app-${bot.botId}`}>
                  {creating ? t('slackBridge.action.creatingApp') : t('slackBridge.action.createApp')}
                </Button>
              )}
              <Button size="sm" variant={canManageApps ? 'ghost' : 'secondary'} icon={<Plug />} onClick={() => actions.connect(bot)} data-testid={`sb-bot-connect-${bot.botId}`}>
                {t(canManageApps ? 'slackBridge.action.connectManual' : 'slackBridge.action.connect')}
              </Button>
            </>
          ) : (
            <>
              <Button size="sm" busy={testing} onClick={runTest} data-testid={`sb-bot-test-button-${bot.botId}`}>
                {testing ? t('slackBridge.action.testing') : t('slackBridge.action.test')}
              </Button>
              <IconButton size="sm" label={fmt(t, 'slackBridge.action.more', { name })} icon={<MoreHorizontal />} {...more.button} data-testid={`sb-bot-more-${bot.botId}`} />
              {more.menu}
            </>
          )}
        </>
      )}
    >
      {(note || created || troubles) && (
        <div className="slb-under">
          <div aria-live="polite">{note}</div>
          {troubles && <SlackTroubleNote troubles={troubles} testId={`sb-bot-trouble-${bot.botId}`} {...(actions.setup ? { onSetup: actions.setup } : {})} />}
          {created && (
            <AppCreatedPanel
              t={t}
              bot={bot}
              app={created}
              bound={configured}
              onboarding={onboarding && canManageApps}
              onConnect={() => (configured ? actions.replace(bot) : actions.connectCreated?.(bot, created))}
              onDismiss={() => actions.dismissCreated?.(bot)}
              {...(!configured && canManageApps && actions.deleteApp ? { onDelete: () => actions.deleteApp!(bot, created.appId) } : {})}
            />
          )}
        </div>
      )}
    </Row>
  );
}
