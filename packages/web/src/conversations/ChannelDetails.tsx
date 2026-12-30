/**
 * The details of a channel: its name and topic, who is in it, and archiving,
 * leaving or deleting it (v0.8.6: with what Slack makes of it).
 *
 * A Host with a Slack Bridge that manages channels brings a change of a private
 * channel to Slack. The change counts as soon as Gian has it; what Slack then
 * refuses stands here as a note, and in a toast for a channel that is gone from
 * here. An older Host, or a channel that isn't in Slack, shows none of it.
 */
import { useEffect, useRef, useState } from 'react';
import { Archive, LogOut, Trash2, Users } from 'lucide-react';
import { useT } from '../i18n/index.js';
import { readChannel, runArchiveChannel, runLeaveChannel, runUpdateChannel, type ChannelChange } from '../operations/groups.js';
import { slackBridgeApp } from '../settings/slack-bridge/app-bridge.js';
import { fmt } from '../settings/slack-bridge/copy.js';
import { followSlackAway, SlackTroubleNote, tellSlackRefused, useSlackTroubles } from '../settings/slack-bridge/SlackTroubleNote.js';
import { followSlack, useFreshSlackWatch } from '../settings/slack-bridge/slack-watch.js';
import { isMapped, managesSlack } from '../settings/slack-bridge/status-model.js';
import { Alert, Button, Field, Input, TextArea } from '../ui/index.js';
import { channelErrorText, restoreChannel, tellArchived } from './channel-actions.js';
import { DeleteChannelDialog } from './DeleteChannelDialog.js';
import type { ConversationDirectoryEntry } from './shared-types.js';

export function ChannelDetails({ channelId, entry, onChanged, onGone, onManageMembers }: {
  channelId: string;
  entry: ConversationDirectoryEntry | null;
  /** The lists are to be read again; `gone`: the owner is out of this conversation, or it is deleted. */
  onChanged: (gone?: boolean) => unknown;
  /** The channel is archived, left or deleted: nothing more to show of it. */
  onGone?: () => void;
  onManageMembers?: () => void;
}) {
  const t = useT();
  const title = entry?.title ?? '';
  const [name, setName] = useState(title);
  /** Null until the Host has said it. */
  const [topic, setTopic] = useState<string | null>(null);
  const [topicLost, setTopicLost] = useState(false);
  const saved = useRef({ name: title, topic: null as string | null });
  const [busy, setBusy] = useState<'save' | 'archive' | 'leave' | null>(null);
  const [error, setError] = useState<{ text: string; of: 'save' | 'rest' } | null>(null);
  const [said, setSaid] = useState('');
  const [deleting, setDeleting] = useState(false);
  const watch = useFreshSlackWatch(channelId);
  const slack = watch.kind === 'ready' && managesSlack(watch.status) ? watch.status : null;
  const mapped = !!slack && isMapped(slack, channelId);
  const troubles = useSlackTroubles('channel', channelId, title);

  // What somebody is typing stays when the channel changes elsewhere.
  useEffect(() => {
    const before = saved.current.name;
    saved.current.name = title;
    setName(current => (current === before ? title : current));
    const controller = new AbortController();
    setTopicLost(false);
    void readChannel(channelId, controller.signal).then(({ conversation }) => {
      if (controller.signal.aborted) return;
      const old = saved.current.topic;
      const next = conversation.topic ?? '';
      saved.current.topic = next;
      setTopic(current => (current === null || current === old ? next : current));
    }, () => { if (!controller.signal.aborted) setTopicLost(saved.current.topic === null); });
    return () => controller.abort();
  }, [channelId, title]);

  const change: ChannelChange = {
    ...(name.trim() !== saved.current.name ? { name: name.trim() } : {}),
    ...(topic !== null && topic.trim() !== saved.current.topic ? { topic: topic.trim() } : {}),
  };
  const canSave = !!name.trim() && Object.keys(change).length > 0 && busy === null;
  /** The change is made; a list that can't be read again right now is no failure of it. */
  const reload = (gone = false) => { void Promise.resolve(onChanged(gone)).catch(() => undefined); };
  const start = (what: typeof busy) => { setBusy(what); setError(null); setSaid(''); };
  const fail = (cause: unknown, of: 'save' | 'rest' = 'rest') => setError({ text: channelErrorText(t, cause), of });
  const wrong = (of: 'save' | 'rest') => error?.of === of && <Alert small tone="danger" data-testid="channel-info-error">{error.text}</Alert>;

  const save = async () => {
    start('save');
    try {
      const { conversation } = await runUpdateChannel({ channelId, change });
      const now = { name: conversation.name ?? name.trim(), topic: conversation.topic ?? '' };
      saved.current = now;
      // What was typed since stays, and can be saved next.
      setName(current => (current === name ? now.name : current));
      setTopic(current => (current === topic ? now.topic : current));
      setSaid(t('im.channel.saved'));
      if (mapped) void followSlack();
      reload();
    } catch (cause) { fail(cause, 'save'); } finally { setBusy(null); }
  };

  const archive = async () => {
    start('archive');
    try {
      await runArchiveChannel({ channelId });
      const open = slackBridgeApp().openConversation;
      tellArchived(t, channelId, title, () => { void restoreChannel(t, channelId, title, onChanged).then(back => { if (back) open?.(channelId); }); });
      if (mapped) void followSlackAway(t, 'channel', channelId, title);
      onGone?.();
      reload();
    } catch (cause) { fail(cause); } finally { setBusy(null); }
  };

  const leave = async () => {
    const owner = entry?.members.find(member => member.kind === 'owner');
    if (!owner) return;
    start('leave');
    try {
      const { slackWarning } = await runLeaveChannel({ channelId, memberId: owner.id });
      if (slackWarning) tellSlackRefused(t, fmt(t, 'im.channel.leftNotSlack', { name: title }), slackWarning, t('im.channel.leftNotSlack.todo'));
      onGone?.();
      reload(true);
    } catch (cause) { fail(cause); } finally { setBusy(null); }
  };

  return (
    <>
      <section className="cv-side-section"><h3>{t('im.sidebars.info.details')}</h3>
        <Field label={t('im.sidebars.info.name')}>
          <Input value={name} data-testid="channel-name-input" onChange={event => { setName(event.target.value); setSaid(''); }} />
        </Field>
        <Field label={t('im.sidebars.info.topic')} {...(topicLost ? { help: t('im.channel.topicUnread') } : {})}>
          <TextArea rows={3} value={topic ?? ''} disabled={topic === null} data-testid="channel-topic-input" onChange={event => { setTopic(event.target.value); setSaid(''); }} />
        </Field>
        <div className="cv-side-acts">
          <Button size="sm" variant="primary" data-testid="channel-info-save" busy={busy === 'save'} disabled={!canSave} onClick={() => void save()}>{t('im.sidebars.info.save')}</Button>
          <span className="cv-side-said" role="status" data-testid="channel-info-said">{said}</span>
        </div>
        {wrong('save')}
        {mapped && <p className="cv-side-note" data-testid="channel-info-slack">{t(slack.enabled ? 'im.channel.inSlack' : 'im.channel.inSlackOff')}</p>}
        {troubles && <SlackTroubleNote narrow troubles={troubles} testId="channel-slack-trouble" />}
      </section>
      <section className="cv-side-section"><h3>{t('im.sidebars.info.members')}</h3>
        {onManageMembers && (
          <div className="cv-side-acts">
            <Button size="sm" icon={<Users />} data-testid="info-manage-members" onClick={onManageMembers}>{t('im.members.manage')} · {entry?.members.length ?? 0}</Button>
          </div>
        )}
      </section>
      <section className="cv-side-section">
        <div className="cv-side-acts">
          <Button size="sm" icon={<Archive />} busy={busy === 'archive'} disabled={busy !== null} data-testid="channel-info-archive" onClick={() => void archive()}>{t('im.sidebars.info.archive')}</Button>
          <Button size="sm" icon={<LogOut />} busy={busy === 'leave'} disabled={busy !== null} data-testid="channel-info-leave" onClick={() => void leave()}>{t('im.sidebars.info.leave')}</Button>
          {slack && <Button size="sm" variant="danger-soft" icon={<Trash2 />} disabled={busy !== null} data-testid="channel-info-delete" onClick={() => setDeleting(true)}>{t('im.channel.delete')}</Button>}
        </div>
        {wrong('rest')}
      </section>
      {deleting && <DeleteChannelDialog channelId={channelId} name={title} mapped={mapped} onClose={() => setDeleting(false)}
                                        onDeleted={() => { setDeleting(false); onGone?.(); reload(true); }} />}
    </>
  );
}
