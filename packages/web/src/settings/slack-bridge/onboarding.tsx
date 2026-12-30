/**
 * Connecting a bot where the Host helps with it (v0.8.5). A Host that has
 * onboarding answers `GET /config-token/status`; without that answer nothing of
 * this shows, and the page is as it was.
 *
 * - `SetUpDialog`: the three ways to give a bot its Slack app, the easiest
 *   first: the bot does it, Gian creates the app, or everything by hand.
 * - `PairLine`: how long the app configuration tokens are good for.
 * - `AppDiff`: what a bot's app in Slack lacks.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Check, Copy, KeyRound, Sparkles } from 'lucide-react';
import { formatDayTime } from '@gian/shared';
import { loadSlackConfigToken, loadSlackOnboardingPrompt, type SlackAppDiff, type SlackBridgeAppResult, type SlackBridgeBot, type SlackConfigTokenStatus } from '../../api.js';
import { createSlackBridgeBotApp, type SlackBridgeDispatch } from '../../operations/slack-bridge.js';
import { Button, Dialog, Row, StepMark } from '../../ui/index.js';
import { errorText, fmt, type Translate } from './copy.js';
import { Note } from './parts.js';
import { botName } from './status-model.js';

/** What the Host knows of the pair; null while it hasn't said that it has
 *  onboarding. Read again whenever the pair comes or goes. */
export function useSlackConfigToken(saved: boolean | undefined): [SlackConfigTokenStatus | null, (next: SlackConfigTokenStatus) => void] {
  const [pair, setPair] = useState<SlackConfigTokenStatus | null>(null);
  useEffect(() => {
    let gone = false;
    loadSlackConfigToken().then(next => { if (!gone) setPair(next); }, () => undefined);
    return () => { gone = true; };
  }, [saved]);
  return [pair, setPair];
}

/** A button that copies the words for a bot, and says so for a moment. */
export function CopyPrompt({ t, bot, appId, size = 'sm', primary = false, onError, onCopied }: {
  t: Translate; bot: SlackBridgeBot; appId?: string; size?: 'sm' | 'md'; primary?: boolean; onError: (text: string) => void; onCopied?: () => void;
}) {
  const [state, setState] = useState<'idle' | 'busy' | 'copied'>('idle');
  const timer = useRef(0);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const copy = useCallback(() => {
    setState('busy');
    loadSlackOnboardingPrompt(bot.botId, appId).then(prompt => navigator.clipboard.writeText(prompt)).then(() => {
      setState('copied');
      onCopied?.();
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setState('idle'), 2000);
    }, (error: unknown) => { setState('idle'); onError(fmt(t, 'slackBridge.setUp.copyFailed', { error: errorText(t, error) })); });
  }, [appId, bot.botId, onCopied, onError, t]);
  return (
    <Button size={size} variant={primary ? 'primary' : 'secondary'} icon={state === 'copied' ? <Check /> : <Copy />} busy={state === 'busy'} onClick={copy} data-testid={`sb-copy-prompt-${bot.botId}`}>
      <span aria-live="polite">{t(state === 'copied' ? 'slackBridge.connect.copied' : 'slackBridge.setUp.copy')}</span>
    </Button>
  );
}

export function SetUpDialog({ t, bot, pairSaved, dispatch, onClose, onPair, onCreated, onByHand }: {
  t: Translate;
  bot: SlackBridgeBot;
  /** The app configuration tokens, which the first two ways need, are saved. */
  pairSaved: boolean;
  dispatch: SlackBridgeDispatch | null;
  onClose: () => void;
  onPair: () => void;
  onCreated: (result: SlackBridgeAppResult) => void;
  onByHand: () => void;
}) {
  const name = botName(bot);
  const [creating, setCreating] = useState(false);
  const [copied, setCopied] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const create = () => {
    setCreating(true);
    setFailure(null);
    createSlackBridgeBotApp(dispatch, bot.botId).then(onCreated, (error: unknown) => {
      setCreating(false);
      setFailure(fmt(t, 'slackBridge.appCreate.failed', { bot: name, error: errorText(t, error, 'apps') }));
    });
  };
  const way = (n: 1 | 2 | 3, key: string, control: ReactNode, more?: ReactNode) => (
    <Row leading={<StepMark n={n} />} label={fmt(t, `slackBridge.setUp.${key}`, { bot: name })} help={fmt(t, `slackBridge.setUp.${key}.line`, { bot: name })} control={control} data-testid={`sb-way-${key}`}>
      {more}
    </Row>
  );
  return (
    <Dialog
      title={fmt(t, 'slackBridge.connect.title', { bot: name })}
      description={t('slackBridge.connect.intro')}
      onClose={onClose}
      busy={creating}
      error={failure}
      errorTestId="sb-set-up-error"
      data-testid="sb-set-up-dialog"
      footer={<Button onClick={onClose} data-testid="sb-set-up-close">{t('slackBridge.common.close')}</Button>}
    >
      <div className="slb-fields">
        {!pairSaved && (
          <Note tone="warn" title={t('slackBridge.setUp.needPair')} testId="sb-set-up-pair"
                action={<Button size="sm" icon={<KeyRound />} onClick={onPair} data-testid="sb-set-up-pair-set">{t('slackBridge.credential.set')}</Button>}>
            <span>{t('slackBridge.setUp.needPairLine')}</span>
          </Note>
        )}
        <div>
          {way(1, 'bot', <CopyPrompt t={t} bot={bot} primary={pairSaved} onError={setFailure} onCopied={() => setCopied(true)} />,
            <div aria-live="polite">{copied && <p className="slb-quiet" data-testid="sb-prompt-next">{fmt(t, 'slackBridge.setUp.bot.next', { bot: name })}</p>}</div>)}
          {way(2, 'gian', (
            <Button size="sm" icon={<Sparkles />} busy={creating} disabled={!pairSaved} onClick={create} data-testid={`sb-bot-create-app-${bot.botId}`}>
              {t(creating ? 'slackBridge.action.creatingApp' : 'slackBridge.action.createApp')}
            </Button>
          ))}
          {way(3, 'hand', <Button size="sm" onClick={onByHand} data-testid="sb-way-hand-open">{t('slackBridge.setUp.hand.open')}</Button>)}
        </div>
      </div>
    </Dialog>
  );
}

/** Until when the pair is good, and when it was renewed: what the Host knows of it. */
export function pairLine(t: Translate, { expires_at: until, last_rotated_at: renewed }: SlackConfigTokenStatus, now = new Date()): string {
  return [
    t('slackBridge.apps.renews'),
    until > 0 ? fmt(t, until * 1000 > now.getTime() ? 'slackBridge.apps.goodUntil' : 'slackBridge.apps.ranOut', { when: formatDayTime(until * 1000, now) }) : null,
    renewed > 0 ? fmt(t, 'slackBridge.apps.renewed', { when: formatDayTime(renewed * 1000, now) }) : null,
  ].filter(Boolean).join(' ');
}

export interface AddedGroup {
  id: 'bot' | 'user' | 'events' | 'settings';
  title: string;
  /** `name`: what Slack calls it. */
  items: Array<{ words: string; name?: string }>;
}

/** What an update adds, in plain words; a name Gian has no words for stays. */
export function addedGroups(t: Translate, diff: SlackAppDiff): AddedGroup[] {
  const named = (blocks: string[], names: string[] = []) => names.map(name => {
    const key = blocks.map(block => `slackBridge.${block}.${name}`).find(one => t(one) !== one);
    return { words: t(key ?? 'slackBridge.adds.unknown'), name };
  });
  const settings = [
    diff.socket_mode_enabled ? null : t('slackBridge.adds.socket'),
    diff.messages_tab_enabled && !diff.messages_tab_read_only_enabled ? null : t('slackBridge.adds.messages'),
  ].filter((words): words is string => !!words);
  const groups: AddedGroup[] = [
    { id: 'bot', title: t('slackBridge.adds.bot'), items: named(['scope'], diff.missing_scopes) },
    { id: 'user', title: t('slackBridge.adds.user'), items: named(['userScope', 'scope'], diff.missing_user_scopes) },
    { id: 'events', title: t('slackBridge.adds.events'), items: named(['event'], diff.missing_events) },
    { id: 'settings', title: t('slackBridge.adds.settings'), items: settings.map(words => ({ words })) },
  ];
  const filled = groups.filter(group => group.items.length > 0);
  return filled.length > 0 ? filled : [{ ...groups[3]!, items: [{ words: t('slackBridge.adds.other') }] }];
}

/** What the app lacks, a line each. */
export function diffLines(t: Translate, diff: SlackAppDiff): string[] {
  const lines = [
    diff.missing_scopes.length > 0 ? fmt(t, 'slackBridge.appCheck.scopes', { names: diff.missing_scopes.join(', ') }) : null,
    diff.missing_user_scopes?.length ? fmt(t, 'slackBridge.appCheck.userScopes', { names: diff.missing_user_scopes.join(', ') }) : null,
    diff.missing_events.length > 0 ? fmt(t, 'slackBridge.appCheck.events', { names: diff.missing_events.join(', ') }) : null,
    diff.socket_mode_enabled ? null : t('slackBridge.appCheck.socketOff'),
    !diff.messages_tab_enabled ? t('slackBridge.appCheck.messagesOff') : diff.messages_tab_read_only_enabled ? t('slackBridge.appCheck.messagesReadOnly') : null,
  ].filter((line): line is string => !!line);
  return lines.length > 0 ? lines : [t('slackBridge.appCheck.other')];
}

export function AppCheckNote({ t, bot, diff, onUpdate, onDismiss }: {
  t: Translate; bot: SlackBridgeBot; diff: SlackAppDiff; onUpdate?: () => void; onDismiss: () => void;
}) {
  const lines = diffLines(t, diff);
  return (
    <Note tone={diff.needs_update ? 'warn' : 'ok'} title={t(diff.needs_update ? 'slackBridge.appCheck.lacks' : 'slackBridge.appCheck.complete')} testId={`sb-app-check-${bot.botId}`}
          onDismiss={onDismiss} dismissLabel={t('slackBridge.common.dismiss')}
          action={diff.needs_update && onUpdate && <Button size="sm" onClick={onUpdate}>{t('slackBridge.menu.updateApp')}</Button>}>
      {diff.needs_update && lines.map(line => <span key={line}>{line}</span>)}
    </Note>
  );
}
