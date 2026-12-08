/**
 * A bot's Activity: what it is doing (pause / resume), the questions that
 * need the owner, its work (active, then finished in pages), the Worker
 * conversations this device may open, and its recent record lines.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { BotsReadResult, RemoteBot } from '@gian/remote-protocol';
import { botPillParts, botTagLabel, botsState } from '../../controller/bots.js';
import type { BotCommandResult } from '../../controller/types.js';
import { useT } from '../../i18n/index.js';
import { useRemoteActions, useRemoteState } from '../controller-context.js';
import { BotAsks, BotPill } from '../bots.js';
import { formatRelativeTime } from '../format.js';
import { useViewportMode } from '../viewport.js';
import { BotStateWord, ErrorNote, Section, useBotCommand, useBotErrorText, useBotManagement } from './common.js';

type WorkItem = BotCommandResult<'bots.work'>['items'][number];
const ACTIVE: ReadonlySet<WorkItem['status']> = new Set(['open', 'working', 'waiting', 'needs_user']);

export function BotActivity({ bot, detail }: { bot: RemoteBot; detail: BotsReadResult | undefined }) {
  return (
    <>
      <BotStatusCard bot={bot} detail={detail} />
      {detail && detail.asks.length > 0 && (
        <AsksSection bot={bot} detail={detail} />
      )}
      <WorkSections bot={bot} detail={detail} />
      <WorkersSection detail={detail} />
      <RecentSection detail={detail} />
    </>
  );
}

function AsksSection({ bot, detail }: { bot: RemoteBot; detail: BotsReadResult }) {
  const t = useT();
  return (
    <Section title={t('botm.activity.needsYou', { n: detail.asks.length })} testId="rw-bm-asks">
      <BotAsks bot={bot} detail={detail} />
    </Section>
  );
}

/** What the bot is doing in words, and Pause / Resume. */
export function BotStatusCard({ bot, detail }: { bot: RemoteBot; detail: BotsReadResult | undefined }) {
  const t = useT();
  const { online } = useBotManagement();
  const paused = bot.state === 'paused';
  return (
    <section className="rw-card rw-bm-status" data-testid="rw-bm-status">
      <div className="rw-card-row">
        <div className="rw-bm-status-text">
          <span className="rw-bm-status-line">
            {(botPillParts(bot).length === 0 || bot.state === 'failed' || bot.state === 'done' || bot.state === 'not_ready')
              && <BotStateWord bot={bot} besidePill />}
            <BotPill bot={bot} inline />
            {!paused && bot.state === 'idle' && bot.counts.watching === 0 && <span className="rw-bm-muted">{t('botm.status.quiet')}</span>}
          </span>
          <span className="rw-bm-muted">
            {bot.state === 'not_ready' ? t('bots.notReady')
              : paused ? t('botm.status.pausedHint')
                : detail?.working ? t('bots.message.working')
                  : bot.last_activity_at ? t('botm.status.lastActive', { when: formatRelativeTime(bot.last_activity_at) }) : null}
          </span>
        </div>
        <PauseButton bot={bot} disabled={!online} />
      </div>
    </section>
  );
}

/** Pause is undone by Resume and loses nothing: no confirmation. */
export function PauseButton({ bot, disabled }: { bot: RemoteBot; disabled: boolean }) {
  const t = useT();
  const command = useBotCommand();
  const errorText = useBotErrorText();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const paused = bot.state === 'paused';
  const run = () => {
        setBusy(true);
    setError(null);
    command('bots.pause', { bot_id: bot.id, paused: !paused })
      .catch(setError)
      .finally(() => setBusy(false));
  };
  return (
    <span className="rw-bm-pause">
      <button type="button" className={`btn sm ${paused ? 'primary' : 'secondary'}`} disabled={disabled || busy}
        aria-pressed={paused} onClick={run} data-testid="rw-bm-pause">
        {t(paused ? 'botm.resume' : 'botm.pause')}
      </button>
      {error !== null && <span className="rw-bm-inline-error" role="alert">{errorText(error)}</span>}
    </span>
  );
}

/** Paged bots.work: every page loaded so far, re-read when the bots change. */
function useBotWork(botId: string) {
  const state = useRemoteState();
  const command = useBotCommand();
  const revision = botsState(state).revision ?? '';
  const [items, setItems] = useState<WorkItem[]>([]);
  const [next, setNext] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);
  const loaded = useRef(0);
  const generation = useRef(0);

  const load = useCallback(async (from: number, upTo: number) => {
        const mine = ++generation.current;
    setLoading(true);
    setError(null);
    try {
      let offset: number | null = from;
      const collected: WorkItem[] = [];
      do {
        const page: BotCommandResult<'bots.work'> = await command('bots.work', { bot_id: botId, ...(offset ? { offset } : {}) });
        collected.push(...page.items);
        offset = page.next_offset;
      } while (offset !== null && from + collected.length < upTo);
      if (mine !== generation.current) return;
      setItems(previous => {
        const merged = from === 0 ? collected : [...previous.filter(item => !collected.some(c => c.id === item.id)), ...collected];
        loaded.current = merged.length;
        return merged;
      });
      setNext(offset);
    } catch (caught) {
      if (mine === generation.current) setError(caught);
    } finally {
      if (mine === generation.current) setLoading(false);
    }
  }, [command, botId]);

  // First page, and the pages already shown again after bots.changed.
  useEffect(() => { void load(0, Math.max(1, loaded.current)); }, [load, revision]);
  return {
    items, loading, error,
    more: next !== null ? () => void load(next, next + 1) : null,
    retry: () => void load(0, Math.max(1, loaded.current)),
  };
}

function WorkSections({ bot, detail }: { bot: RemoteBot; detail: BotsReadResult | undefined }) {
  const t = useT();
  const errorText = useBotErrorText();
  const work = useBotWork(bot.id);
  const active = work.items.filter(item => ACTIVE.has(item.status));
  const finished = work.items.filter(item => !ACTIVE.has(item.status));
  return (
    <>
      <Section title={t('botm.work.active')} testId="rw-bm-work-active">
        {work.error !== null && <ErrorNote onRetry={work.retry}>{errorText(work.error)}</ErrorNote>}
        {active.length === 0 && !work.loading && work.error === null && <p className="rw-card-hint">{t('botm.work.noneActive')}</p>}
        {active.length > 0 && (
          <ul className="rw-bm-list">
            {active.map(item => <WorkRow key={item.id} item={item} detail={detail} />)}
          </ul>
        )}
      </Section>
      <Section title={t('botm.work.finished')} testId="rw-bm-work-finished">
        {finished.length === 0 && !work.loading && work.error === null && <p className="rw-card-hint">{t('botm.work.noneFinished')}</p>}
        {finished.length > 0 && (
          <ul className="rw-bm-list">
            {finished.map(item => <WorkRow key={item.id} item={item} detail={detail} />)}
          </ul>
        )}
        {work.loading && <span className="rw-bm-muted" role="status">{t('botm.loading')}</span>}
        {work.more && !work.loading && (
          <button type="button" className="btn sm ghost rw-bm-more" onClick={work.more}>{t('botm.work.more')}</button>
        )}
      </Section>
    </>
  );
}

const WORK_TONE: Record<WorkItem['status'], string> = {
  open: 'idle', working: 'work', waiting: 'idle', needs_user: 'need', done: 'done', cancelled: 'idle',
};

/** One piece of work; tap to see its goal, outcome and Workers. */
function WorkRow({ item, detail }: { item: WorkItem; detail: BotsReadResult | undefined }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const task = detail?.tasks.find(entry => entry.id === item.id);
  const panelId = `rw-bm-work-${item.id}`;
  return (
    <li className={`rw-bm-work${open ? ' open' : ''}`} data-testid={`rw-bm-work-${item.id}`}>
      <button type="button" className="rw-bm-work-head" aria-expanded={open} aria-controls={panelId} onClick={() => setOpen(value => !value)}>
        <span className={`rw-bm-dot ${WORK_TONE[item.status]}`} aria-hidden="true" />
        <span className="rw-bm-work-main">
          <span className="rw-bm-work-title">{item.title}</span>
          <span className="rw-bm-work-sub">
            {task?.step ? t('botm.work.step', { index: task.step.index, total: task.step.total, title: task.step.title })
              : item.outcome ?? t(`botm.work.status.${item.status}`)}
          </span>
        </span>
        <span className="rw-bm-work-side">
          <span className={`rw-bm-status-word ${WORK_TONE[item.status]}`}>{t(`botm.work.status.${item.status}`)}</span>
          <span className="rw-row-time">{formatRelativeTime(item.updated_at)}</span>
        </span>
      </button>
      {open && (
        <div className="rw-bm-work-body" id={panelId}>
          {item.goal && <p className="rw-bm-work-goal"><span className="rw-bm-label">{t('botm.work.goal')}</span>{item.goal}</p>}
          {item.outcome && <p className="rw-bm-work-goal"><span className="rw-bm-label">{t('botm.work.outcome')}</span>{item.outcome}</p>}
          {item.workers.length > 0 && (
            <div className="rw-bm-work-workers">
              <span className="rw-bm-label">{t('botm.workers.title')}</span>
              {item.workers.map(sessionId => <WorkerLink key={sessionId} sessionId={sessionId} detail={detail} />)}
            </div>
          )}
        </div>
      )}
    </li>
  );
}

/** A Worker of a piece of work: opens when this device may open it. */
function WorkerLink({ sessionId, detail }: { sessionId: string; detail: BotsReadResult | undefined }) {
  const t = useT();
  const openWorker = useOpenWorker();
  const worker = detail?.workers.find(entry => entry.session_id === sessionId);
  if (!worker) return <span className="rw-bm-muted">{t('botm.workers.hidden')}</span>;
  return (
    <button type="button" className="btn xs secondary rw-bm-worker-link" onClick={() => openWorker(sessionId)}>
      {worker.title}
    </button>
  );
}

function useOpenWorker(): (sessionId: string) => void {
  const actions = useRemoteActions();
  const mode = useViewportMode();
  return (sessionId: string) => {
    actions.selectSession(sessionId);
    if (mode === 'narrow') actions.openMobilePage('chat');
  };
}

const WORKER_TONE: Record<BotsReadResult['workers'][number]['status'], string> = {
  active: 'work', completed: 'done', failed: 'fail', stopped: 'idle', unknown: 'idle',
};

function WorkersSection({ detail }: { detail: BotsReadResult | undefined }) {
  const t = useT();
  const openWorker = useOpenWorker();
  const workers = detail?.workers ?? [];
  return (
    <Section title={t('botm.workers.title')} testId="rw-bm-workers">
      {workers.length === 0
        ? <p className="rw-card-hint">{detail ? t('botm.workers.none') : t('botm.loading')}</p>
        : (
          <ul className="rw-bm-list">
            {workers.map(worker => (
              <li key={worker.session_id}>
                <button type="button" className="rw-bm-worker" onClick={() => openWorker(worker.session_id)}
                  aria-label={t('botm.workers.open', { title: worker.title })}>
                  <span className={`rw-bm-dot ${WORKER_TONE[worker.status]}`} aria-hidden="true" />
                  <span className="rw-bm-work-main">
                    <span className="rw-bm-work-title">{worker.title}</span>
                    <span className="rw-bm-work-sub">
                      {t(`botm.workers.status.${worker.status}`)}
                      {worker.awaiting_reply && <span className="rw-bm-badge need">{t('botm.workers.awaiting')}</span>}
                    </span>
                  </span>
                  <span className="rw-row-time">{formatRelativeTime(worker.updated_at)}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
    </Section>
  );
}

/** The bot's latest record lines, newest first (the chat has them all). */
function RecentSection({ detail }: { detail: BotsReadResult | undefined }) {
  const t = useT();
  const openWorker = useOpenWorker();
  const notes = [...(detail?.notes ?? [])].reverse().slice(0, 8);
  if (notes.length === 0) return null;
  return (
    <Section title={t('botm.recent')} testId="rw-bm-recent">
      <ul className="rw-bm-list rw-bm-notes">
        {notes.map(note => {
          const part = note.part;
          const tag = botTagLabel(part.type === 'note' ? part.tag : 'work');
          const text = part.type === 'note' ? part.text : part.type === 'task' ? t('botm.recent.started', { title: part.title }) : '';
          const target = part.type === 'note' ? part.session_id : undefined;
          const body = (
            <>
              <span className="event-tag">{tag}</span>
              <span className="event-text">{text}</span>
              <span className="rw-row-time">{formatRelativeTime(note.at)}</span>
            </>
          );
          return (
            <li key={part.id} className="event-line rw-bm-note">
              {target
                ? <button type="button" className="rw-bm-note-btn" onClick={() => openWorker(target)}>{body}</button>
                : body}
            </li>
          );
        })}
      </ul>
    </Section>
  );
}
