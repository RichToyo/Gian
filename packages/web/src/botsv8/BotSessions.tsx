import { useEffect, useMemo, useRef, useState, type Ref } from 'react';
import { History } from 'lucide-react';
import type { PaBotActivityView, Session } from '@gian/shared';
import type { BotDetail, BotView } from '../bots/bots-client.js';
import { useBotAgents, useBotHistory } from '../bots/bots-store.js';
import { AgentLogo } from '../components/AgentLogo.js';
import { BotAvatar } from '../components/AssistantAvatar.js';
import { useT } from '../i18n/index.js';
import { workStatus } from '../presentation/work-status.js';
import { Button, EmptyLine, OpenRow, Section, tip, useRowMenu } from '../ui/index.js';
import { newTabEntry } from '../workbench/new-tab-entry.js';
import { OPENS, openHow } from '../workbench/open-gesture.js';
import { formatDrawerDuration, useDrawerClock } from './BotTaskDrawer.js';
import { botSessionList, sessionsWaiting, sessionWord, waitingWith, type BotSessionRow } from './bot-sessions.js';
import { RowTime, WorkerStatus } from './status.js';

/** So many at first, and so many more each time. */
const STEP = 50;

/** What the list of a bot looked like when one of its sessions was opened over it: Back finds it so. */
const left = new Map<string, { shown: number; opened: string }>();

/**
 * A bot's tab "Sessions" (v0.8.5): its own session, then every Worker, one row
 * each in the parts of the tab "Tasks". A click opens it beside.
 */
export function BotSessions({ bot, detail, activity, sessions, onOpenMessages, onOpen, onOpenTab }: {
  bot: BotView;
  detail: BotDetail | null;
  activity: PaBotActivityView | null;
  sessions: readonly Session[];
  /** To its own session: the messages beside this. */
  onOpenMessages: () => void;
  onOpen: (sessionId: string, title: string) => void;
  onOpenTab: (sessionId: string) => void;
}) {
  const t = useT();
  const agents = useBotAgents();
  const history = useBotHistory();
  const waiting = useMemo(() => sessionsWaiting(waitingWith(activity, detail)), [activity, detail]);
  const list = useMemo(() => botSessionList({ bot, workers: detail?.workers ?? [], sessions, history, waiting }), [bot, detail?.workers, sessions, history, waiting]);
  const now = useDrawerClock(list.workers.some(row => row.state === 'working'));
  const [back] = useState(() => left.get(bot.id));
  const [shown, setShown] = useState(back?.shown ?? STEP);
  const opened = useRef<HTMLDivElement>(null);
  useEffect(() => { left.delete(bot.id); opened.current?.scrollIntoView({ block: 'center' }); }, [bot.id]);

  const tasks = new Map((detail?.workItems ?? []).map(job => [job.id, job.title]));
  const row = (item: BotSessionRow, kind: keyof typeof list) => {
    const { sessionId, title, worker, session, state } = item;
    const agent = agents.find(candidate => candidate.id === (worker?.agentId ?? session?.agent_id));
    const from = worker?.createdAt ?? session?.created_at;
    const agentName = agent?.name ?? session?.agent_name ?? null;
    const facts = [
      state && t(`status.${workStatus(state)}`), agentName,
      worker?.model ?? worker?.modelId ?? session?.model, worker?.effort ?? session?.thinking_effort,
      from && item.at && formatDrawerDuration(from, state === 'working' ? now : item.at),
    ].filter(Boolean).join(' · ');
    const more = [facts, worker?.jobId && tasks.get(worker.jobId)].filter(Boolean).join('\n');
    return (
      <SessionRow
        key={sessionId} item={item} rowRef={back?.opened === sessionId ? opened : undefined}
        agent={session?.proxy_plugin_id ?? session?.executor ?? agent?.pluginId ?? agent?.proxy ?? null} agentName={agentName}
        earlier={kind === 'earlier'} more={more}
        onOpen={() => { left.set(bot.id, { shown, opened: sessionId }); onOpen(sessionId, title); }} onOpenTab={() => onOpenTab(sessionId)}
      />
    );
  };

  const chat = bot.sessionId ? sessions.find(session => session.id === bot.sessionId) ?? null : null;
  const ownState = bot.sessionId && waiting.has(bot.sessionId) ? 'needs' as const : bot.pausedAt ? 'paused' as const : sessionWord(null, chat, false);
  const all = list.workers.length + list.archived.length + list.earlier.length;
  // One end for the three lists: what is archived comes after every Worker.
  const archivedFrom = list.workers.length, earlierFrom = archivedFrom + list.archived.length;
  const part = (rows: BotSessionRow[], from: number) => rows.slice(0, Math.max(0, shown - from));
  const count = (n: number) => <span>{n}</span>;
  return (
    <>
      {bot.sessionId && (
        <Section>
          <OpenRow data-testid="bot-session-own" leading={<BotAvatar bot={bot} size={16} />} label={bot.name} help={t('bots8.sessions.own')} tips={tip(t('bots8.sessions.toMessages'))} onOpen={onOpenMessages}
                   end={<>{ownState !== 'done' && <WorkerStatus state={ownState} />}<RowTime at={chat?.updated_at} /></>} />
        </Section>
      )}
      <Section title={t('bots8.sessions.workers')} aside={list.workers.length > 0 && count(list.workers.length)} data-testid="bot-sessions-workers">
        {part(list.workers, 0).map(item => row(item, 'workers'))}
        {detail === null ? <EmptyLine busy data-testid="bot-sessions-loading">{t('common.loading')}</EmptyLine>
          : list.workers.length === 0 && <EmptyLine>{t('bots8.sessions.none')}</EmptyLine>}
      </Section>
      {shown > archivedFrom && list.archived.length > 0 && (
        <Section title={t('bots8.sessions.archived')} aside={count(list.archived.length)} about={t('bots8.sessions.archived.about')} data-testid="bot-sessions-archived">
          {part(list.archived, archivedFrom).map(item => row(item, 'archived'))}
        </Section>
      )}
      {shown > earlierFrom && list.earlier.length > 0 && (
        <Section title={t('bots8.earlier')} aside={count(list.earlier.length)} data-testid="bot-sessions-earlier">
          {part(list.earlier, earlierFrom).map(item => row(item, 'earlier'))}
        </Section>
      )}
      {all > shown && (
        <div className="ui-section-acts">
          <Button size="sm" variant="ghost" data-testid="bot-sessions-more" onClick={() => setShown(value => value + STEP)}>
            {t('bots8.repo.more').replace('{n}', String(Math.min(STEP, all - shown)))}
          </Button>
        </div>
      )}
    </>
  );
}

function SessionRow({ item, agent, agentName, earlier, more, rowRef, onOpen, onOpenTab }: {
  item: BotSessionRow;
  agent: string | null;
  agentName: string | null;
  earlier: boolean;
  more: string;
  rowRef: Ref<HTMLDivElement> | undefined;
  onOpen: () => void;
  onOpenTab: () => void;
}) {
  const t = useT();
  const menu = useRowMenu();
  // A click opens it beside; a click that asks for a tab of its own gets one.
  const open = () => { const how = openHow(); if (how.background || how.target) onOpenTab(); else onOpen(); };
  return (
    <OpenRow
      ref={rowRef} data-testid={`bot-session-${item.sessionId}`} label={item.title} onOpen={open}
      leading={earlier ? <History aria-hidden /> : <AgentLogo proxy={agent} fallback={agentName ?? item.title} size={16} />}
      end={<>{item.state && <WorkerStatus state={item.state} />}{item.at && <RowTime at={new Date(item.at).toISOString()} />}</>}
      tips={{ 'data-tip': [item.title, more].filter(Boolean).join('\n'), ...(more && { 'aria-description': more }) }}
      openProps={{ ...OPENS, ...menu(item.title, [newTabEntry(t, onOpenTab)]) }}
    />
  );
}
