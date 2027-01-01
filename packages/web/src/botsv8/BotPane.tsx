import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUpRight, CalendarClock, Plug } from 'lucide-react';
import { useClock } from '@gian/chat-ui';
import { formatDayTime, type Schedule, type Session } from '@gian/shared';
import { loadSchedules } from '../api.js';
import { botAutomations } from '../automations8/automations-adapter.js';
import type { BotDetail, BotView } from '../bots/bots-client.js';
import { useBotLifecycle } from '../bots/bot-lifecycle.js';
import { refreshBotActivity, useBotActivity } from '../bots/bots-store.js';
import { usePendingApprovalIds } from '../controllers/pending-approvals.js';
import { agoWords } from '../connectors8/connector-parts.js';
import { isOver, tookIt, useInbound, useNow } from '../connectors8/inbound.js';
import { liveLinks, overLinks, overWords } from '../connectors8/connector-ends.js';
import { useT } from '../i18n/index.js';
import { kindWords } from '../presentation/assistant-transcript.js';
import { frequencySummary, scheduleStatusLabelKey, watchWords } from '../presentation/schedule.js';
import { Button, EmptyLine, PageBody, Row, Section, Status } from '../ui/index.js';
import { countsWork, useHostFeatures } from '../utils/host-features.js';
import { BotPaneMemory } from './BotPaneMemory.js';
import { BotSessions } from './BotSessions.js';
import { BotTaskDrawer } from './BotTaskDrawer.js';

import type { BotViewTab } from './bot-side.js';

export type BotPaneTab = BotViewTab;

interface CompactAutomation {
  id: string;
  name: string;
  schedule: string;
  status: 'active' | 'paused' | 'other';
  statusLabel: string;
}

interface CompactConnector {
  id: string;
  name: string;
  /** Its last event and how long ago, or that there was none. */
  last?: string;
  statusLabel: string;
  active: boolean;
}

/** A bot's tabs Tasks, Sessions, Plugins and Memory. */
export function BotPane({
  bot,
  detail,
  tab,
  sessions,
  onOpenMessages,
  openWorkerId,
  onOpenWorker,
  onOpenSession,
  onOpenMemory,
  onOpenMessage,
  onOpenAutomationsSettings,
  onOpenConnectorsSettings,
}: {
  bot: BotView;
  detail: BotDetail | null;
  /** The bot view to show (chosen in the main title row's tabs). */
  tab: BotPaneTab;
  sessions: readonly Session[];
  onOpenMessages: () => void;
  openWorkerId: string | null;
  onOpenWorker: (sessionId: string, title?: string) => void;
  onOpenSession: (sessionId: string) => void;
  onOpenMemory: (path: string, mode?: 'preview' | 'source') => void;
  onOpenMessage?: ((entryId: string) => void) | undefined;
  onOpenAutomationsSettings?: () => void;
  onOpenConnectorsSettings?: () => void;
}) {
  const t = useT();
  const activity = useBotActivity(bot.id);
  // The Host doesn't say that a bot's Activity changed when an approval of its
  // own session comes or is answered; the app knows of it.
  const asked = usePendingApprovalIds(bot.sessionId ?? '');
  const read = useRef(asked);
  useEffect(() => {
    if (read.current === asked) return;
    read.current = asked;
    void refreshBotActivity(bot.id);
  }, [asked, bot.id]);
  const shown = useMemo(() => (tab === 'plugin' ? [bot] : []), [bot, tab]);
  const inbound = useInbound(shown);
  // With a Host that has it: a deadline that a connector takes back leaves these lists too.
  const features = useHostFeatures();
  useBotLifecycle(bot.id, tab === 'plugin' && countsWork(features));
  const { links } = inbound;
  const now = useNow();
  const [schedules, setSchedules] = useState<Schedule[]>([]);

  useEffect(() => {
    if (tab !== 'plugin') return;
    if (!bot.sessionId) {
      setSchedules([]);
      return;
    }
    let cancelled = false;
    void loadSchedules({ statuses: ['active', 'paused'], limit: 50 })
      .then(result => {
        if (!cancelled) setSchedules(botAutomations(result.schedules ?? [], bot));
      })
      .catch(() => {
        if (!cancelled) setSchedules([]);
      });
    return () => { cancelled = true; };
  }, [bot, tab]);

  const watchingAutomations = useMemo(
    () => (activity?.watching ?? []).filter(item => item.kind === 'automation'),
    [activity],
  );
  const watchingConnectors = useMemo(
    () => (activity?.watching ?? []).filter(item => item.kind === 'connector'),
    [activity],
  );

  // The Host has a deadline as a timer and as a schedule with the same ID: it
  // is listed as the timer. One that was taken back isn't listed as a schedule
  // until they are read again, either. A paused one is no timer, so it is.
  const timers = detail?.followups;
  const wasTimer = useRef(new Set<string>()).current;
  timers?.forEach(timer => wasTimer.add(timer.id));
  const clock = useClock();
  const compactAutomations = useMemo<CompactAutomation[]>(() => {
    const merged: Schedule[] = [];
    const seen = new Set(timers?.map(timer => timer.id));
    for (const schedule of [...(detail?.automations ?? []), ...schedules]) {
      if (schedule.status === 'archived' || seen.has(schedule.id) || (schedule.status === 'active' && wasTimer.has(schedule.id))) continue;
      seen.add(schedule.id);
      merged.push(schedule);
    }
    if (merged.length > 0) {
      return merged.map(schedule => ({
        id: schedule.id,
        name: schedule.name,
        schedule: frequencySummary(schedule.trigger, t),
        status: schedule.status === 'active' ? 'active' : schedule.status === 'paused' ? 'paused' : 'other',
        statusLabel: t(scheduleStatusLabelKey(schedule.status)),
      }));
    }
    return watchingAutomations.map(item => ({
      id: item.id,
      name: item.title,
      schedule: watchWords(item.detail ?? '', t),
      status: item.status === 'paused' ? 'paused' : 'active',
      statusLabel: t(item.status === 'paused' ? 'status.paused' : 'bots8.pane.enabled'),
    }));
  }, [clock, detail?.automations, timers, schedules, watchingAutomations, t]);

  const compactConnectors = useMemo<CompactConnector[]>(() => {
    const seen = new Set<string>();
    const list: CompactConnector[] = [];
    for (const { binding } of [...liveLinks(links), ...overLinks(links)]) {
      seen.add(binding.id);
      seen.add(binding.name.toLowerCase());
      if (isOver(binding)) {
        list.push({ id: binding.id, name: binding.name, last: overWords(binding, now, t), statusLabel: t('conn8.over'), active: false });
        continue;
      }
      const last = binding.recentEvents?.find(tookIt);
      list.push({
        id: binding.id,
        name: binding.name,
        last: last ? `${kindWords(last.kind)} · ${agoWords(Date.parse(last.time), now, t)}` : t('conn8.noEvent'),
        statusLabel: t(binding.wake ? 'bots8.pane.wake' : 'bots8.pane.recordOnly'),
        active: binding.wake,
      });
    }
    for (const item of watchingConnectors) {
      if (seen.has(item.id) || seen.has(item.title.toLowerCase())) continue;
      list.push({
        id: item.id,
        name: item.title,
        statusLabel: item.detail || t('bots8.pane.enabled'),
        active: item.status !== 'paused',
      });
    }
    return list;
  }, [links, now, watchingConnectors, t]);

  const manage = (go: (() => void) | undefined, testId: string) => go && (
    <Button size="sm" variant="ghost" data-testid={testId} onClick={go}>{t('bots8.pane.manage')}<ArrowUpRight aria-hidden /></Button>
  );

  return (
    <PageBody side label={t('bots8.pane.label').replace('{bot}', bot.name)} testId="botpane" data-tab={tab}>
      {tab === 'task' && (
        <BotTaskDrawer botId={bot.id} detail={detail} activity={activity} openWorkerId={openWorkerId}
                       onOpenWorker={onOpenWorker} onOpenSession={onOpenSession} />
      )}
      {tab === 'sessions' && <BotSessions key={bot.id} bot={bot} detail={detail} activity={activity} sessions={sessions} onOpenMessages={onOpenMessages} onOpen={onOpenWorker} onOpenTab={onOpenSession} />}
      {tab === 'plugin' && (
        <>
          <Section title={t('bots8.pane.timers')} aside={manage(onOpenAutomationsSettings, 'botpane-automations-settings')} data-testid="botpane-automations">
            {timers?.map(timer => (
              <Row key={timer.id} inline className="is-line" leading={<CalendarClock aria-hidden />} label={timer.note} control={<span className="ui-row-help">{timer.dueAt ? formatDayTime(timer.dueAt) : ''}</span>} />
            ))}
            {!timers?.length && compactAutomations.length === 0 && <EmptyLine>{t('bots8.pane.noAutomations')}</EmptyLine>}
            {compactAutomations.length > 0 && <div role="list">{compactAutomations.map(item => (
              <Row key={item.id} role="listitem" inline className="is-line" data-testid={`botpane-automation-${item.id}`} leading={<CalendarClock aria-hidden />} label={item.name} help={item.schedule}
                   control={<Status state={item.status === 'active' ? 'ready' : 'paused'}>{item.statusLabel}</Status>} />
            ))}</div>}
          </Section>
          <Section title={t('bots8.tab.connectors')} aside={manage(onOpenConnectorsSettings, 'botpane-connectors-settings')} data-testid="botpane-connectors">
            {inbound.failed.length > 0 && <EmptyLine role="alert">{t('conn8.read.bots').replace('{bots}', bot.name)}</EmptyLine>}
            {compactConnectors.length === 0 && inbound.failed.length === 0 && <EmptyLine>{t('bots8.pane.noConnectors')}</EmptyLine>}
            {compactConnectors.length > 0 && <div role="list">{compactConnectors.map(item => (
              <Row key={item.id} role="listitem" inline className="is-line" data-testid={`botpane-connector-${item.id}`} leading={<Plug aria-hidden />} label={item.name} help={item.last}
                   control={<Status state={item.active ? 'ready' : 'off'}>{item.statusLabel}</Status>} />
            ))}</div>}
          </Section>
        </>
      )}
      {tab === 'memory' && <BotPaneMemory key={bot.id} botId={bot.id} updatedAt={activity?.memoryUpdatedAt} onOpen={onOpenMemory} facts={{
        changed: activity, ownSessionId: bot.sessionId ?? null, sessions, workers: detail?.workers ?? [], onOpenMessages, onOpenSession, onOpenMessage,
      }} />}
    </PageBody>
  );
}
