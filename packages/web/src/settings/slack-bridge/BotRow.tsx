/**
 * One bot on Settings › Slack Bridge (slack-bridge.md §2, §5): avatar, name,
 * `@handle · detail`, the status chip, then Connect… or Test and More. Error
 * rows, a failed direct message and test results expand in place.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Copy, KeyRound, MoreHorizontal, Plug, Stethoscope, Unplug } from 'lucide-react';
import { SlackBridgeRequestError, type SlackBridgeBot, type SlackBridgeBotUpsertResult, type SlackBridgeVerification } from '../../api.js';
import { useAnchoredMenu } from '../../components/ContextMenu.js';
import { IdentityFace } from '../../identity/IdentityFace.js';
import { useBotLook } from '../../identity/looks.js';
import { bindSlackBridgeBot, testSlackBridgeBotConnection, type SlackBridgeDispatch } from '../../operations/slack-bridge.js';
import { Button, IconButton } from '../../ui/index.js';
import { errorText, fmt, type Translate } from './copy.js';
import { isTokenErrorCode, rowErrorLeadKey, stepErrorLeadKey } from './error-copy.js';
import { botChecks, CheckList, failureCauses, Note, Spinner, StatusChip } from './parts.js';
import { botDetail, botDetailKind, botName, botStateLine, chipFor, isConfigured, normalizeState } from './status-model.js';
import { pickSteps } from './ConnectDialog.js';

type TestOutcome =
  | { kind: 'result'; result: SlackBridgeVerification }
  | { kind: 'error'; text: string };

export interface BotRowActions {
  connect: (bot: SlackBridgeBot) => void;
  replace: (bot: SlackBridgeBot) => void;
  disconnect: (bot: SlackBridgeBot) => void;
  copyManifest: (bot: SlackBridgeBot) => void;
  /** The direct message's Try again answered (the page applies the bot). */
  dmRetried: (result: SlackBridgeBotUpsertResult) => void;
}

export function BotRow({ t, bot, ownerSlackUserId, dispatch, actions, now }: {
  t: Translate;
  bot: SlackBridgeBot;
  ownerSlackUserId: string;
  dispatch: SlackBridgeDispatch | null;
  actions: BotRowActions;
  now?: Date;
}) {
  const name = botName(bot);
  const look = useBotLook({ id: bot.botId });
  const openMenu = useAnchoredMenu();
  const moreRef = useRef<HTMLButtonElement>(null);
  const [testing, setTesting] = useState(false);
  const [test, setTest] = useState<TestOutcome | null>(null);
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
    testSlackBridgeBotConnection(dispatch, bot.botId).then(
      result => { setTesting(false); setTest({ kind: 'result', result }); },
      (error: unknown) => {
        setTesting(false);
        const failure = error instanceof SlackBridgeRequestError ? error : null;
        setTest({ kind: 'error', text: failure?.status === 404 ? t('slackBridge.test.noTokens') : errorText(t, error) });
      },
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

  const more = () => {
    const button = moreRef.current;
    if (!button) return;
    // The shared menu does not hand focus back; Escape returns it here (§9).
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') requestAnimationFrame(() => button.focus());
      if (event.key === 'Escape' || event.key === 'Enter') document.removeEventListener('keydown', onKey, true);
    };
    document.addEventListener('keydown', onKey, true);
    const then = (run: () => void) => () => { document.removeEventListener('keydown', onKey, true); button.focus(); run(); };
    openMenu(button, [
      { id: 'test', label: t('slackBridge.menu.test'), icon: Stethoscope, onSelect: then(runTest) },
      { id: 'manifest', label: t('slackBridge.menu.manifest'), icon: Copy, onSelect: then(() => actions.copyManifest(bot)) },
      { id: 'replace', label: t('slackBridge.menu.replace'), icon: KeyRound, onSelect: then(() => actions.replace(bot)) },
      { kind: 'separator', id: 'sep' },
      { id: 'disconnect', label: t('slackBridge.menu.disconnect'), icon: Unplug, danger: true, onSelect: then(() => actions.disconnect(bot)) },
    ]);
  };

  const chipLabel = t(chipFor(state).labelKey);
  const accessibleName = `${name}, ${chipLabel}, ${botDetail(t, bot, ownerSlackUserId, now)}`;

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
  } else if (state === 'error') {
    const token = isTokenErrorCode(bot.errorCode);
    note = (
      <Note
        tone="err"
        title={t(rowErrorLeadKey(bot.errorCode))}
        testId={`sb-bot-error-${bot.botId}`}
        action={token ? <Button size="sm" onClick={() => actions.replace(bot)}>{t('slackBridge.menu.replace')}</Button> : undefined}
      >
        {bot.lastError && <span className="slb-mono">{bot.lastError}</span>}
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
          <Button size="sm" onClick={retryDm} disabled={dmBusy} data-testid={`sb-bot-dm-retry-${bot.botId}`}>
            {dmBusy && <Spinner />}{t('slackBridge.dm.retry')}
          </Button>
        )}
      >
        {bot.dmError && <span className="slb-mono">{bot.dmError}</span>}
        <span>{dmFailed ?? t('slackBridge.dm.body')}</span>
      </Note>
    );
  }

  return (
    <div className={note ? 'slb-brow has-note' : 'slb-brow'} role="group" aria-label={accessibleName} data-testid={`sb-bot-${bot.botId}`} data-state={state}>
      <div className="slb-row slb-bot-row">
        <IdentityFace name={name} look={look} size={28} shape="tile" />
        <div className="slb-row-text">
          <strong>{name}</strong>
          <span>{botStateLine(t, bot, ownerSlackUserId, now)}</span>
        </div>
        <div className="slb-row-controls">
          <StatusChip state={state} t={t} />
          {!configured ? (
            <Button size="sm" icon={<Plug />} onClick={() => actions.connect(bot)} data-testid={`sb-bot-connect-${bot.botId}`}>
              {t('slackBridge.action.connect')}
            </Button>
          ) : (
            <>
              <Button size="sm" variant="ghost" onClick={runTest} disabled={testing} aria-busy={testing || undefined} data-testid={`sb-bot-test-button-${bot.botId}`}>
                {testing ? <><Spinner />{t('slackBridge.action.testing')}</> : t('slackBridge.action.test')}
              </Button>
              <IconButton
                ref={moreRef}
                size="sm"
                label={fmt(t, 'slackBridge.action.more', { name })}
                icon={<MoreHorizontal />}
                aria-haspopup="menu"
                onClick={more}
                data-testid={`sb-bot-more-${bot.botId}`}
              />
            </>
          )}
        </div>
      </div>
      {note && <div className="slb-brow-note" aria-live="polite">{note}</div>}
    </div>
  );
}
