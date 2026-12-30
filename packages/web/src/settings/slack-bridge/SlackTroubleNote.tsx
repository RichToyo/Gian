/**
 * A change that is made in Gian and didn't reach Slack (v0.8.6), where it
 * belongs: in the channel's details or members, in the bot's settings, and once
 * in Settings › Slack Bridge. Gian never sends it again by itself: "Try again"
 * is somebody's own click, and says how it went.
 */
import { useState } from 'react';
import { X } from 'lucide-react';
import type { SlackBridgeStatus } from '../../api.js';
import { toast } from '../../feedback.js';
import { useT } from '../../i18n/index.js';
import { isSlackMember, readChannel, runInviteAgain, runJoinChannel, runUpdateChannel } from '../../operations/groups.js';
import { Alert, Button, IconButton } from '../../ui/index.js';
import { slackBridgeApp, useSlackBridgeApp } from './app-bridge.js';
import { errorText, type Translate } from './copy.js';
import { dismissSlackWarning, followSlack, openWarnings, readSlackWatch, useSlackWatch } from './slack-watch.js';
import { slackTrouble, slackWhy, wantsSetup, type SlackTrouble } from './slack-words.js';

/** The same change once more. The Host compares with what it knows of Slack, so
 *  only what is missing there is sent. */
async function sendAgain({ retry, at }: SlackTrouble): Promise<void> {
  if (at.kind !== 'channel') return;
  const channelId = at.id;
  if (retry === 'join') { await runJoinChannel({ channelId }); return; }
  const { conversation, members } = await readChannel(channelId);
  if (retry === 'channel') {
    await runUpdateChannel({ channelId, change: { name: conversation.name ?? '', topic: conversation.topic ?? '', archived: !!conversation.archived_at } });
    return;
  }
  const memberIds = members.filter(member => member.kind === 'bot' || isSlackMember(member.id)).map(member => member.id);
  if (memberIds.length > 0) await runInviteAgain({ channelId, memberIds });
}

/** Sends it again and waits for Slack. Null: Slack has it now; else what to say. */
async function tryAgain(t: Translate, trouble: SlackTrouble): Promise<string | null> {
  const { operation, target } = trouble.warning;
  await sendAgain(trouble);
  const refused = await followSlack();
  const now = await readSlackWatch();
  if (refused?.target === target || now.kind !== 'ready' || openWarnings(now.status).some(one => one.operation === operation && one.target === target)) return t(refused ? 'slackSync.still' : 'slackSync.silent');
  toast({ kind: 'success', message: t('slackSync.fixed') });
  return null;
}

export function SlackTroubleNote({ troubles: [trouble, ...older], narrow = false, onSetup, onDone, testId = 'slack-trouble' }: {
  /** The newest first. That one has the buttons; the next comes up once it is
   *  through or put away. */
  troubles: [SlackTrouble, ...SlackTrouble[]];
  /** In a side pane: its buttons stand under the words. */
  narrow?: boolean;
  /** On the settings page itself; elsewhere the app opens it. */
  onSetup?: () => void;
  /** Something was tried, or it was put away. */
  onDone?: () => void;
  testId?: string;
}) {
  const t = useT() as Translate;
  const app = useSlackBridgeApp();
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<string | null>(null);
  const setup = onSetup ?? app.openSetup;
  const again = async () => {
    if (busy) return;
    setBusy(true);
    setSaid(null);
    try {
      setSaid(await tryAgain(t, trouble));
    } catch (error) {
      setSaid(errorText(t, error));
    } finally {
      setBusy(false);
      onDone?.();
    }
  };
  return (
    <Alert
      small
      tone="warning"
      className={narrow ? 'slb-note is-narrow' : 'slb-note'}
      title={trouble.title}
      data-testid={testId}
      data-operation={trouble.warning.operation}
      action={(
        <>
          {trouble.retry && <Button size="sm" busy={busy} onClick={() => { void again(); }} data-testid={`${testId}-again`}>{t('slackSync.again')}</Button>}
          {trouble.setup && setup && <Button size="sm" onClick={() => setup()} data-testid={`${testId}-setup`}>{t('slackBridge.workspace.title')}</Button>}
          <IconButton size="sm" label={t('slackBridge.common.dismiss')} icon={<X />} data-testid={`${testId}-dismiss`}
                      onClick={() => { setSaid(null); dismissSlackWarning(trouble.warning); onDone?.(); }} />
        </>
      )}
    >
      <span>{[trouble.why, trouble.todo].filter(Boolean).join(' ')}</span>
      {older.map(({ warning, title, why }) => <span key={`${warning.operation}|${warning.target}|${warning.at}`} data-testid={`${testId}-older`}>{title}. {why}</span>)}
      {said && <span role="status" data-testid={`${testId}-said`}>{said}</span>}
    </Alert>
  );
}

/** What Slack refused of one channel or bot; null when that is nothing, and on a
 *  Host that doesn't change Slack. */
export function useSlackTroubles(kind: 'channel' | 'bot', id: string, name?: string | null): [SlackTrouble, ...SlackTrouble[]] | null {
  const t = useT() as Translate;
  const watch = useSlackWatch();
  return watch.kind === 'ready' ? some(troublesOf(t, watch.status, name).filter(({ at }) => at.kind === kind && at.id === id)) : null;
}

export const troublesOf = (t: Translate, status: SlackBridgeStatus, name?: string | null): SlackTrouble[] => openWarnings(status).map(warning => slackTrouble(t, status, warning, name));
/** Null instead of an empty list. */
export const some = <T,>([first, ...rest]: T[]): [T, ...T[]] | null => (first === undefined ? null : [first, ...rest]);

/** For what has no page left: the channel or the bot is gone from Gian, and
 *  this is what Slack said to it. It stays until somebody closes it. */
export function tellSlackRefused(t: Translate, title: string, code: string, todo: string): void {
  const setup = slackBridgeApp().openSetup;
  toast({
    kind: 'warning', title, message: `${slackWhy(t, code)} ${todo}`, duration: 0,
    ...(wantsSetup(code) && setup ? { action: { label: t('slackBridge.workspace.title'), run: () => setup() } } : {}),
  });
}

/** After a change that closes its own page: Slack's refusal comes later, so it
 *  is said in a toast. */
export async function followSlackAway(t: Translate, kind: 'channel' | 'bot', id: string, name: string): Promise<void> {
  const refused = await followSlack(...(kind === 'bot' ? [id] : []));
  const now = await readSlackWatch();
  if (!refused || now.kind !== 'ready') return;
  const trouble = slackTrouble(t, now.status, refused, name);
  if (trouble.at.kind === kind && trouble.at.id === id) tellTrouble(t, trouble);
}

/** The same note as a toast, with the one button that helps most. */
function tellTrouble(t: Translate, trouble: SlackTrouble): void {
  const setup = trouble.setup ? slackBridgeApp().openSetup : null;
  const words = [trouble.why, trouble.todo].filter(Boolean).join(' ');
  const again = () => {
    void tryAgain(t, trouble).catch((error: unknown) => errorText(t, error)).then(said => {
      if (said) toast({ kind: 'warning', title: trouble.title, message: said, duration: 0 });
    });
  };
  toast({
    kind: 'warning', title: trouble.title, message: words, duration: 0,
    ...(setup ? { action: { label: t('slackBridge.workspace.title'), run: () => setup() } } : trouble.retry ? { action: { label: t('slackSync.again'), run: again } } : {}),
  });
}
