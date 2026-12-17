import { useEffect, useMemo, useState } from 'react';
import { ArrowUpRight, CalendarClock, Plug } from 'lucide-react';
import type { Schedule } from '@gian/shared';
import { loadSchedules } from '../api.js';
import { botAutomations } from '../automations8/automations-adapter.js';
import { loadBotConnectors, type BotConnector, type BotDetail, type BotView } from '../bots/bots-client.js';
import { useBotActivity } from '../bots/bots-store.js';
import { useConnectorsRevision } from '../bots/connector-tokens.js';
import { useT } from '../i18n/index.js';
import { frequencySummary, scheduleStatusLabelKey } from '../presentation/schedule.js';
import { BotPaneMemory } from './BotPaneMemory.js';
import { BotTaskDrawer } from './BotTaskDrawer.js';

import type { BotViewTab } from './bot-side.js';

export type BotPaneTab = BotViewTab;

function clock(at: number | null | undefined): string {
  if (!at) return '';
  return new Date(at).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' });
}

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
  statusLabel: string;
  active: boolean;
}

/** Body of the unified bot sidebar. */
export function BotPane({
  bot,
  detail,
  tab,
  openWorkerId,
  onOpenWorker,
  onOpenSession,
  onOpenMemory,
  onOpenAutomationsSettings,
  onOpenConnectorsSettings,
}: {
  bot: BotView;
  detail: BotDetail | null;
  /** The bot view to show (chosen in the main title row's tabs). */
  tab: BotPaneTab;
  openWorkerId: string | null;
  onOpenWorker: (sessionId: string) => void;
  onOpenSession: (sessionId: string) => void;
  onOpenMemory: (path: string, mode?: 'preview' | 'source') => void;
  onOpenAutomationsSettings?: () => void;
  onOpenConnectorsSettings?: () => void;
}) {
  const t = useT();
  const activity = useBotActivity(bot.id);
  const connectorsRevision = useConnectorsRevision();
  const [bindings, setBindings] = useState<BotConnector[]>([]);
  const [schedules, setSchedules] = useState<Schedule[]>([]);

  useEffect(() => {
    if (tab !== 'plugin') return;
    const controller = new AbortController();
    void loadBotConnectors(bot.id, controller.signal)
      .then(result => { if (!controller.signal.aborted) setBindings(result.bindings); })
      .catch(() => { if (!controller.signal.aborted) setBindings([]); });
    return () => controller.abort();
  }, [bot.id, connectorsRevision, tab]);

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

  const compactAutomations = useMemo<CompactAutomation[]>(() => {
    const merged: Schedule[] = [];
    const seen = new Set<string>();
    for (const schedule of [...(detail?.automations ?? []), ...schedules]) {
      if (schedule.status === 'archived' || seen.has(schedule.id)) continue;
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
      schedule: item.detail ?? '',
      status: item.status === 'paused' ? 'paused' : 'active',
      statusLabel: t(item.status === 'paused' ? 'bots8.status.paused' : 'bots8.pane.enabled'),
    }));
  }, [detail?.automations, schedules, watchingAutomations, t]);

  const compactConnectors = useMemo<CompactConnector[]>(() => {
    const seen = new Set<string>();
    const list: CompactConnector[] = [];
    for (const binding of bindings) {
      seen.add(binding.id);
      seen.add(binding.name.toLowerCase());
      list.push({
        id: binding.id,
        name: binding.name,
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
  }, [bindings, watchingConnectors, t]);

  return (
    <div className="bp8" role="region" aria-label={t('bots8.pane.label').replace('{bot}', bot.name)} data-testid="botpane" data-tab={tab}>
      <div className="bp8-body">
        {tab === 'task' && (
          <BotTaskDrawer botId={bot.id} detail={detail} activity={activity} openWorkerId={openWorkerId}
                         onOpenWorker={onOpenWorker} onOpenSession={onOpenSession} />
        )}
        {tab === 'plugin' && (
          <>
            <section className="bp8-section" data-testid="botpane-automations" aria-label={t('bots8.pane.timers')}>
              <h4 className="cap8 bp8-split">
                <span>{t('bots8.pane.timers')}</span>
                {onOpenAutomationsSettings && (
                  <button type="button" className="link8 bp8-manage" data-testid="botpane-automations-settings" onClick={onOpenAutomationsSettings}>
                    {t('bots8.pane.manage')}<ArrowUpRight aria-hidden />
                  </button>
                )}
              </h4>
              {(detail?.followups ?? []).map(timer => (
                <div key={timer.id} className="bp8-line"><CalendarClock aria-hidden /><span>{timer.note}</span><span className="bp8-dim">{clock(timer.dueAt)}</span></div>
              ))}
              {compactAutomations.length === 0 ? (
                <p className="bp8-empty">{t('bots8.pane.noAutomations')}</p>
              ) : (
                <ul className="bp8-compact-list">
                  {compactAutomations.map(item => (
                    <li key={item.id} className="bp8-compact-row" data-testid={`botpane-automation-${item.id}`}>
                      <CalendarClock aria-hidden className="bp8-compact-ic" />
                      <div className="bp8-compact-main">
                        <span className="bp8-compact-name">{item.name}</span>
                        {item.schedule && <span className="bp8-compact-sub">{item.schedule}</span>}
                      </div>
                      <span className="pill8 bp8-compact-pill" data-tone={item.status === 'active' ? 'running' : 'paused'}>
                        {item.statusLabel}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </section>
            <section className="bp8-section" data-testid="botpane-connectors" aria-label={t('bots8.tab.connectors')}>
              <h4 className="cap8 bp8-split">
                <span>{t('bots8.tab.connectors')}</span>
                {onOpenConnectorsSettings && (
                  <button type="button" className="link8 bp8-manage" data-testid="botpane-connectors-settings" onClick={onOpenConnectorsSettings}>
                    {t('bots8.pane.manage')}<ArrowUpRight aria-hidden />
                  </button>
                )}
              </h4>
              {compactConnectors.length === 0 ? (
                <p className="bp8-empty">{t('bots8.pane.noConnectors')}</p>
              ) : (
                <ul className="bp8-compact-list">
                  {compactConnectors.map(item => (
                    <li key={item.id} className="bp8-compact-row" data-testid={`botpane-connector-${item.id}`}>
                      <Plug aria-hidden className="bp8-compact-ic" />
                      <div className="bp8-compact-main">
                        <span className="bp8-compact-name">{item.name}</span>
                      </div>
                      <span className="pill8 bp8-compact-pill" data-tone={item.active ? 'running' : 'paused'}>
                        {item.statusLabel}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </section>          </>
        )}
        {tab === 'memory' && <BotPaneMemory botId={bot.id} updatedAt={bot.memoryUpdatedAt} onOpen={onOpenMemory} />}
      </div>
    </div>
  );
}
