import { useEffect, useMemo, useState } from 'react';
import { ArrowUpRight, CalendarClock, Hand, Plug } from 'lucide-react';
import type { PaNeedsYouItem, Schedule } from '@gian/shared';
import { loadSchedules } from '../api.js';
import { botAutomations } from '../automations8/automations-adapter.js';
import { answerBotAsk, loadBotConnectors, type BotConnector, type BotDetail, type BotView } from '../bots/bots-client.js';
import { refreshBotActivity, useBotActivity } from '../bots/bots-store.js';
import { useConnectorsRevision } from '../bots/connector-tokens.js';
import { toast } from '../feedback.js';
import { useT } from '../i18n/index.js';
import { frequencySummary, scheduleStatusLabelKey } from '../presentation/schedule.js';
import { BotPaneHistory, BotPaneMemory } from './BotPaneMemory.js';

export type BotPaneTab = 'now' | 'upcoming' | 'history' | 'memory';

function clock(at: number | null | undefined): string {
  if (!at) return '';
  return new Date(at).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' });
}

function NeedsYouCard({ botId, item, onOpenSession }: { botId: string; item: PaNeedsYouItem; onOpenSession: (sessionId: string) => void }) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const answer = async (choice: string) => {
    setBusy(true);
    try {
      await answerBotAsk(botId, item.id, choice);
      await refreshBotActivity(botId);
    } catch (error) {
      toast({ kind: 'error', message: error instanceof Error ? error.message : String(error) });
    } finally { setBusy(false); }
  };
  return (
    <div className="bp8-ask" data-testid={`botpane-ask-${item.id}`}>
      <strong>{item.title}</strong>
      {item.detail && <span className="bp8-dim">{item.detail}</span>}
      <div className="bp8-ask-actions">
        {item.kind === 'ask' && item.options.map((option, index) => (
          <button key={option} type="button" className={index === 0 ? 'btn8 primary8' : 'btn8'} disabled={busy} onClick={() => void answer(option)}>{option}</button>
        ))}
        {(item.kind === 'approval' || item.options.length === 0) && item.sessionId && (
          <button type="button" className="btn8" onClick={() => onOpenSession(item.sessionId!)}>{t('bots8.pane.open')}</button>
        )}
      </div>
    </div>
  );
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

/**
 * The `.botpane` body (0.8 unified right-hand sidebar): **Now** (current work
 * item, what waits on you, running Workers, plus compact Automations &
 * Connectors summaries), **Upcoming** (deadlines, automations, inbound
 * triggers), **History** and **Memory**. Its tabs (and the Bot settings
 * entry) live in the bot page's main title row (`BotPage`), and its title and
 * close button in the `PanelSideDrawer` card, so this renders the body only.
 */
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
    const controller = new AbortController();
    void loadBotConnectors(bot.id, controller.signal)
      .then(result => { if (!controller.signal.aborted) setBindings(result.bindings); })
      .catch(() => { if (!controller.signal.aborted) setBindings([]); });
    return () => controller.abort();
  }, [bot.id, connectorsRevision]);

  useEffect(() => {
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
  }, [bot]);

  const workers = detail?.workers ?? [];
  const running = workers.filter(worker => worker.status === 'active');
  const needs = activity?.needsYou ?? [];
  const current = activity?.working[0] ?? null;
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
        {tab === 'now' && (
          <>
            <h4 className="cap8">{t('bots8.pane.current')}</h4>
            {current ? (
              <div className="bp8-card" data-testid="botpane-current">
                <strong><i className="b8-dot" data-tone="running" aria-hidden />{current.title}</strong>
                <span className="bp8-dim">
                  {[clock(current.startedAt), current.workers.total ? t('bots8.workerMany').replace('{n}', String(current.workers.total)) : null].filter(Boolean).join(' · ')}
                </span>
                {current.currentStep && (
                  <>
                    <span className="bp8-bar" aria-hidden><i style={{ width: `${Math.round(((current.currentStep.index - 1) / current.currentStep.total) * 100)}%` }} /></span>
                    <span className="bp8-dim">{current.currentStep.title}</span>
                  </>
                )}
              </div>
            ) : <p className="bp8-empty">{t('bots8.pane.noWork')}</p>}
            {needs.length > 0 && (
              <>
                <h4 className="cap8"><Hand aria-hidden />{t('bots8.pane.waiting').replace('{n}', String(needs.length))}</h4>
                {needs.map(item => <NeedsYouCard key={item.id} botId={bot.id} item={item} onOpenSession={onOpenSession} />)}
              </>
            )}
            <h4 className="cap8 bp8-split">
              <span>{t('bots8.pane.workers').replace('{n}', String(running.length))}</span>
            </h4>
            {workers.length === 0 && <p className="bp8-empty">{t('bots8.pane.noWorkers')}</p>}
            {workers.slice(0, 6).map(worker => (
              <button key={worker.id} type="button" className={`bp8-card bp8-worker${openWorkerId === worker.sessionId ? ' on' : ''}`}
                      data-testid={`botpane-worker-${worker.sessionId}`} onClick={() => onOpenWorker(worker.sessionId)}>
                <strong>{worker.title}</strong>
                <span className="pill8" data-tone={worker.status === 'active' ? 'running' : 'done'}>{t(worker.status === 'active' ? 'bots8.status.running' : 'bots8.status.done')}</span>
                {worker.reason && <span className="bp8-dim bp8-wide">{worker.reason}</span>}
              </button>
            ))}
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
            </section>
          </>
        )}
        {tab === 'upcoming' && (
          <>
            <h4 className="cap8">{t('bots8.pane.deadlines')}</h4>
            {(detail?.followups ?? []).length === 0 && <p className="bp8-empty">{t('bots8.pane.none')}</p>}
            {(detail?.followups ?? []).map(timer => (
              <div key={timer.id} className="bp8-line"><CalendarClock aria-hidden /><span>{timer.note}</span><span className="bp8-dim">{clock(timer.dueAt)}</span></div>
            ))}
            <section className="bp8-section" data-testid="botpane-automations" aria-label={t('bots8.tab.automations')}>
              <h4 className="cap8 bp8-split">
                <span>{t('bots8.tab.automations')}</span>
                {onOpenAutomationsSettings && (
                  <button type="button" className="link8 bp8-manage" data-testid="botpane-automations-settings" onClick={onOpenAutomationsSettings}>
                    {t('bots8.pane.manage')}<ArrowUpRight aria-hidden />
                  </button>
                )}
              </h4>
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
            <h4 className="cap8 bp8-split"><span>{t('bots8.pane.inbound')}</span>
              {onOpenConnectorsSettings && (
                <button type="button" className="link8" onClick={onOpenConnectorsSettings}>{t('bots8.pane.manage')}<ArrowUpRight aria-hidden /></button>
              )}</h4>
            {compactConnectors.length === 0 && <p className="bp8-empty">{t('bots8.pane.none')}</p>}
            {compactConnectors.map(item => (
              <div key={item.id} className="bp8-line"><Plug aria-hidden /><span>{item.name}</span><span className="bp8-dim">{item.statusLabel}</span></div>
            ))}
          </>
        )}
        {tab === 'history' && <BotPaneHistory done={activity?.done ?? []} onOpenSession={onOpenSession} />}
        {tab === 'memory' && <BotPaneMemory botId={bot.id} updatedAt={bot.memoryUpdatedAt} onOpen={onOpenMemory} />}
      </div>
    </div>
  );
}
