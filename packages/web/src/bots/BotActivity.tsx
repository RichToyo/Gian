import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { ChannelFocus } from '@gian/shared/bot-channel';
import type {
  PaBotActivityView,
  PaNeedsYouItem,
  PaTaskSummary,
  PaWatchItem,
  Session,
} from '@gian/shared';
import { formatTime, ICON_SIZE_SMALL } from '@gian/chat-ui';
import {
  Activity,
  Brain,
  CalendarClock,
  Check,
  ChevronDown,
  ChevronRight,
  CircleHelp,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CircleDot,
  CircleSlash,
  CircleX,
  CornerDownRight,
  FileDiff,
  Flag,
  GitPullRequest,
  Hourglass,
  ListChecks,
  LoaderCircle,
  MessageCircleQuestion,
  MessageSquare,
  MessageSquareReply,
  Pin,
  Plug,
  ShieldCheck,
  ShieldX,
} from 'lucide-react';
import { useT } from '../i18n/index.js';
import { toast } from '../feedback.js';
import { useSessionDirectory } from '../presentation/session-directory.js';
import { useContextMenu } from '../components/ContextMenu.js';
import { AgentLogo } from '../components/AgentLogo.js';
import { BotAvatar } from '../components/AssistantAvatar.js';
import { workerLineMenuEntries } from '../views/transcript-menu.js';
import { answerBotAsk, type BotView } from './bots-client.js';
import {
  patchBotActivity,
  refreshBot,
  refreshBotActivity,
  useBotActivity,
  useBotActivityFailed,
  useBotAgents,
  useBotForSession,
  useBotTask,
} from './bots-store.js';
import {
  artifactChips,
  dueWhen,
  elapsed,
  factChips,
  startedLine,
  stepBar,
  stepTime,
  taskSubline,
  taskTimeline,
  when,
  workerNodeState,
  type EntryNode,
  type ResultChip,
  type TimelineNode,
  type WorkerNode,
} from './activity-model.js';
import {
  isTaskOpen,
  rememberAnswer,
  showTask,
  toggleTask,
  useActivityActions,
  useActivityUi,
} from './activity-ui.js';
import { handleUrlClick } from '../links/external-link-click.js';
import '../styles/chat-status.css';
import '../styles/bot-activity.css';
import { HoldTab } from '../workbench/dirty-tabs.js';

type Bot = Pick<BotView, 'id' | 'name' | 'icon' | 'color' | 'sessionId' | 'agentId'>;

/** The clock for running times; ticks only while something runs. */
function useNow(active: boolean, every = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    if (!active) return;
    const timer = window.setInterval(() => setNow(Date.now()), every);
    return () => window.clearInterval(timer);
  }, [active, every]);
  return now;
}

const capital = (value: string | null | undefined) => (value ? value.charAt(0).toUpperCase() + value.slice(1) : '');

// ─── Task focus ─────────────────────────────────────────────────────────────

/**
 * A task card asked to show a task (`showTask`): the pinned Activity tab
 * shows it when there is one, else the status panel opens at it
 * (`onShow`). Requests made before the caller mounted are old.
 */
export function useActivityFocus(botId: string | null, onShow: () => void): void {
  const ui = useActivityUi();
  const actions = useActivityActions();
  const seen = useRef(ui.focus?.nonce ?? 0);
  const show = useRef(onShow);
  show.current = onShow;
  const pinned = actions?.pinned ?? false;
  const pin = actions?.pin;
  useEffect(() => {
    const focus = ui.focus;
    if (!focus || focus.nonce === seen.current) return;
    seen.current = focus.nonce;
    if (!botId || focus.botId !== botId) return;
    if (pinned && pin) pin();
    else show.current();
  }, [ui.focus, botId, pinned, pin]);
}

// ─── The Activity ───────────────────────────────────────────────────────────

/**
 * The bot's Activity, by task: Needs you, Working on (each task opens to its
 * timeline), Watching, Done, and its memory and context. In the status panel
 * beside the conversation, or pinned as a tab (two columns when wide).
 */
export function BotActivityView({ bot, view, variant, onUnpin, onLeave, onShowConversation, workers, channel }: {
  bot: Bot;
  view: PaBotActivityView;
  /** pinned: a tab of its own; panel: inside the status panel, which has
   *  its own header and shows the context itself (one column, no empty
   *  sections). */
  variant: 'pinned' | 'panel';
  onUnpin?: () => void;
  /** Something opened elsewhere (a Worker, a page): a floating panel goes. */
  onLeave?: () => void;
  /** An approval of the bot's own Agent is answered in its conversation. */
  onShowConversation?: () => void;
  /** The bot's Workers and what each is doing, after Needs you (panel). */
  workers?: ReactNode;
  /** A channel bot (0.7.3): questions are answered where they were asked,
   *  so Needs you links to the question, Jobs opens threads, and Background lists what
   *  never posts in the channel. */
  channel?: { onFocus: (focus: ChannelFocus) => void; background?: ReactNode };
}) {
  const t = useT();
  const ui = useActivityUi();
  const actions = useActivityActions();
  const agents = useBotAgents();
  const agentName = agents.find(agent => agent.id === bot.agentId)?.name ?? null;
  const now = useNow(view.working.length > 0);
  const firstOpen = view.working[0]?.id ?? null;
  const answered = Object.entries(ui.answered)
    .filter(([id, entry]) => entry.botId === bot.id && !view.needsYou.some(item => item.id === id));
  const leave = () => onLeave?.();
  const panel = variant === 'panel';
  const context = view.context;
  const contextShare = context && context.window ? Math.min(1, context.used / context.window) : null;
  const tokens = (value: number) => (value >= 1000 ? `${Math.round(value / 1000)}k` : String(value));

  return (
    <div className={`bot-activity ${variant}`} data-testid={`bot-activity-${variant}`}>
      {!panel && <div className="av-top">
        <span className="av-ic" aria-hidden><Activity /></span>
        <div className="av-who">
          <b>{t('activity.title')}</b>
          <span>
            <BotAvatar bot={bot} size={14} />
            {bot.name}{agentName ? ` · ${agentName}` : ''}
          </span>
        </div>
        {onUnpin && (
          <button type="button" className="av-pin on" data-testid="bot-activity-unpin"
                  title={t('activity.unpin')} aria-label={t('activity.unpin')} onClick={onUnpin}>
            <Pin aria-hidden />
          </button>
        )}
      </div>}
      <div className="av-cols">
        <div className="av-c1">
          {view.needsYou.length > 0 && (
            <section data-testid="activity-needs-you">
              <h3 className="av-h need">{t('activity.section.needsYou')}<span className="n">· {view.needsYou.length}</span></h3>
              {view.needsYou.map(item => (channel && item.focus ? (
                <ChannelLinkRow key={item.id} need title={item.detail || item.title}
                                sub={needWhere(item, t)} onGo={() => channel.onFocus(item.focus!)}
                                testId={`activity-need-${item.id}`} />
              ) : (
                <NeedsYouCard key={item.id} botId={bot.id} botSessionId={bot.sessionId} item={item}
                              onShowConversation={onShowConversation ?? leave} onLeave={leave} />
              )))}
            </section>
          )}
          {answered.map(([id, entry]) => (
            <div key={id} className="av-answered" data-testid={`activity-answered-${id}`}>
              <Check size={ICON_SIZE_SMALL} aria-hidden />
              <span>{entry.title}: {entry.answer}</span>
            </div>
          ))}
          {workers}
          {channel && (view.working.length > 0 || view.done.length > 0) && (
            <section data-testid="activity-jobs">
              <h3 className="av-h">{t('channel.status.jobs')}<span className="n">· {view.working.length + view.done.length}</span></h3>
              {[...view.working, ...view.done].map(task => (
                <ChannelLinkRow key={task.id} title={task.title} state={task.state}
                                sub={[...new Set([t(`activity.task.state.${task.state}`), taskSubline(task, t)])].filter(Boolean).join(' · ')}
                                onGo={task.focus ? () => channel.onFocus(task.focus!) : undefined}
                                testId={`activity-task-${task.id}`} />
              ))}
            </section>
          )}
          {channel?.background}
          {!channel && (!panel || view.working.length > 0) && (
            <section data-testid="activity-working">
              <h3 className="av-h">
                {t('activity.section.working')}
                <span className="n">· {view.working.length > 0 ? view.working.length : t('activity.working.none')}</span>
              </h3>
              {view.working.map(task => (
                <TaskRow key={task.id} bot={bot} task={task} open={isTaskOpen(ui, bot.id, task.id, firstOpen)} firstOpen={firstOpen}
                         focusNonce={ui.focus && ui.focus.botId === bot.id && ui.focus.taskId === task.id ? ui.focus.nonce : 0}
                         now={now} onLeave={leave} />
              ))}
            </section>
          )}
        </div>
        <div className="av-c2">
          {view.watching.length > 0 && (
            <section data-testid="activity-watching">
              <h3 className="av-h">{t('activity.section.watching')}<span className="n">· {view.watching.length}</span></h3>
              {view.watching.map(item => (
                <WatchRow key={`${item.kind}:${item.id}`} botId={bot.id} item={item} now={now} onLeave={leave} />
              ))}
            </section>
          )}
          {!channel && view.done.length > 0 && (
            <section data-testid="activity-done">
              <h3 className="av-h">{t('activity.section.done')}<span className="n">· {t('activity.section.recent')}</span></h3>
              {view.done.map(task => (
                <TaskRow key={task.id} bot={bot} task={task} open={isTaskOpen(ui, bot.id, task.id, firstOpen)} firstOpen={firstOpen}
                         focusNonce={ui.focus && ui.focus.botId === bot.id && ui.focus.taskId === task.id ? ui.focus.nonce : 0}
                         now={now} onLeave={leave} />
              ))}
            </section>
          )}
        </div>
      </div>
      {(!panel || actions?.openMemory || view.memoryUpdatedAt !== null) && <div className="av-foot">
        {actions?.openMemory ? (
          <button type="button" className="av-mem" data-testid="activity-memory"
                  onClick={() => { leave(); actions.openMemory!(bot.id); }}>
            <Brain size={ICON_SIZE_SMALL} aria-hidden />
            <span>{view.memoryUpdatedAt !== null
              ? t('activity.memory.updated').replace('{time}', when(view.memoryUpdatedAt, now, t))
              : t('activity.memory.label')}</span>
            <span className="o">{t('activity.memory.open')}</span>
          </button>
        ) : view.memoryUpdatedAt !== null ? (
          <span className="av-mem" data-testid="activity-memory">
            <Brain size={ICON_SIZE_SMALL} aria-hidden />
            <span>{t('activity.memory.updated').replace('{time}', when(view.memoryUpdatedAt, now, t))}</span>
          </span>
        ) : null}
        {context && !panel && (
          <span
            className="av-ctx"
            data-testid="activity-context"
            title={context.window
              ? t('activity.context.tip').replace('{used}', tokens(context.used)).replace('{window}', tokens(context.window))
              : undefined}
          >
            {contextShare !== null && <i style={{ ['--p' as string]: Math.round(contextShare * 100) }} aria-hidden />}
            <span>{contextShare !== null
              ? t('activity.context').replace('{n}', String(Math.round(contextShare * 100)))
              : t('activity.context.tokens').replace('{used}', tokens(context.used))}</span>
          </span>
        )}
      </div>}
    </div>
  );
}

// ─── Needs you ──────────────────────────────────────────────────────────────

/** Where a channel bot's question waits, for its Status link. */
function needWhere(item: PaNeedsYouItem, t: (key: string) => string): string {
  if (item.focus?.kind === 'channel_question') return `${t('channel.status.inChannel')} · ${formatTime(item.at)}`;
  return `${t('channel.status.inThread')} · ${item.title}`;
}

/** A Status row of a channel bot that only links to where the thing is. */
function ChannelLinkRow({ title, sub, onGo, need, state, testId }: {
  title: string;
  sub: string;
  onGo?: () => void;
  need?: boolean;
  state?: PaTaskSummary['state'];
  testId: string;
}) {
  const t = useT();
  const body = (
    <>
      {need ? <CircleHelp className="lead need" aria-hidden /> : <span className="lead dot" data-state={state} aria-hidden />}
      <span className="mid"><b>{title}</b>{sub && <span className="sub">{sub}</span>}</span>
      {onGo && <span className="r go">{t(need ? 'channel.status.go' : 'channel.thread.title')}<ChevronRight className="chev" size={ICON_SIZE_SMALL} aria-hidden /></span>}
    </>
  );
  return onGo
    ? <button type="button" className={`av-row av-link${need ? ' need' : ''}`} data-testid={testId} onClick={onGo}>{body}</button>
    : <div className={`av-row av-link${need ? ' need' : ''}`} data-testid={testId}>{body}</div>;
}

function NeedsYouCard({ botId, botSessionId, item, onShowConversation, onLeave }: {
  botId: string;
  botSessionId: string | null;
  item: PaNeedsYouItem;
  onShowConversation: () => void;
  onLeave: () => void;
}) {
  const t = useT();
  const directory = useSessionDirectory();
  const [busy, setBusy] = useState(false);
  const [text, setText] = useState('');
  const answer = async (value: string) => {
    const reply = value.trim();
    if (!reply || busy) return;
    setBusy(true);
    try {
      await answerBotAsk(botId, item.id, reply);
      rememberAnswer(botId, item.id, item.title, reply);
      patchBotActivity(botId, view => ({
        ...view,
        needsYou: view.needsYou.filter(entry => entry.id !== item.id),
        counts: { ...view.counts, needsYou: Math.max(0, view.counts.needsYou - 1) },
      }));
      void refreshBotActivity(botId);
      void refreshBot(botId);
    } catch (error) {
      toast({ kind: 'error', message: error instanceof Error ? error.message : t('activity.needs.failed') });
    } finally {
      setBusy(false);
    }
  };
  // A Worker's request is answered in the Worker's own chat, the bot's in the
  // bot's conversation.
  const showRequest = () => {
    const { sessionId, interactionId } = item;
    if (!directory || !sessionId || !interactionId || sessionId === botSessionId) { onShowConversation(); return; }
    onLeave();
    directory.open(sessionId, { interactionId, unavailable: onShowConversation });
  };
  return (
    <div className="av-need" role="group" aria-label={item.title} data-testid={`activity-need-${item.id}`}>
      <div className="h">
        <CircleAlert size={ICON_SIZE_SMALL} aria-hidden />
        <b>{item.title}</b>
        <span className="r">{formatTime(item.at)}</span>
      </div>
      {item.detail && <p>{item.detail}</p>}
      {item.kind === 'ask' ? (
        item.options.length > 0 ? (
          <div className="btns">
            {item.options.map((option, index) => (
              <button key={option} type="button" disabled={busy}
                      className={`btn sm ${index === 0 ? 'primary' : index === item.options.length - 1 && item.options.length > 2 ? 'ghost' : 'secondary'}`}
                      data-testid={`activity-need-option-${option}`}
                      onClick={() => void answer(option)}>
                {option}
              </button>
            ))}
            {item.sessionId && directory && (
              <button type="button" className="btn sm ghost" onClick={() => { onLeave(); directory.open(item.sessionId!); }}>
                {t('activity.needs.openWorker')}
              </button>
            )}
          </div>
        ) : (
          <form className="btns" onSubmit={event => { event.preventDefault(); void answer(text); }}>
            {text.trim() && <HoldTab />}
            <input className="input" value={text} placeholder={t('activity.needs.placeholder')}
                   aria-label={t('activity.needs.placeholder')} onChange={event => setText(event.target.value)} />
            <button type="submit" className="btn sm primary" disabled={busy || !text.trim()}
                    data-testid="activity-need-send">
              {t('activity.needs.answer')}
            </button>
          </form>
        )
      ) : (
        <div className="btns">
          <span className="hint">{t('activity.needs.approval')}</span>
          <button type="button" className="btn sm secondary" onClick={showRequest}>
            {t('activity.needs.show')}
          </button>
        </div>
      )}
    </div>
  );
}

// ─── Tasks ──────────────────────────────────────────────────────────────────

function TaskRow({ bot, task, open, firstOpen, focusNonce, now, onLeave }: {
  bot: Bot;
  task: PaTaskSummary;
  open: boolean;
  /** The task open by default (see `isTaskOpen`). */
  firstOpen: string | null;
  /** A task card asked to show this task (scroll it into view). */
  focusNonce: number;
  now: number;
  onLeave: () => void;
}) {
  const t = useT();
  const directory = useSessionDirectory();
  const openContextMenu = useContextMenu();
  const ref = useRef<HTMLDivElement>(null);
  const finished = task.state === 'done' || task.state === 'failed' || task.state === 'cancelled';
  useEffect(() => {
    if (focusNonce) ref.current?.scrollIntoView?.({ block: 'nearest' });
  }, [focusNonce]);
  // A finished task says what started it when it was not the owner.
  const source: ResultChip[] = task.startedBy === 'automation' || task.startedBy === 'connector'
    ? [{ key: 'source', kind: task.startedBy, label: t(`activity.chip.${task.startedBy}`) }]
    : [];
  const chips = finished ? [...artifactChips(task.outcome?.artifacts, t), ...source] : [];
  const lead = finished
    ? task.state === 'done' ? <CircleCheck className="lead ok" aria-hidden />
      : task.state === 'failed' ? <CircleX className="lead bad" aria-hidden />
      : <CircleSlash className="lead off" aria-hidden />
    : <span className="lead dot" data-state={task.state} aria-hidden />;
  const sub = finished ? (task.outcome?.summary || t(`activity.task.state.${task.state}`)) : taskSubline(task, t);
  const right = finished ? when(task.finishedAt ?? task.updatedAt, now, t, { sayToday: true }) : elapsed(now - task.startedAt);
  return (
    <div ref={ref} className={`av-task${finished ? ' done' : ''}${open ? ' open' : ''}`}
         data-testid={`activity-task-${task.id}`} data-state={task.state}>
      <button
        type="button"
        className="av-row"
        aria-expanded={open}
        onClick={() => toggleTask(bot.id, task.id, firstOpen)}
        onContextMenu={event => openContextMenu(event, [
          { id: 'timeline', label: t(open ? 'activity.task.hide' : 'activity.task.show'), icon: ListChecks, onSelect: () => toggleTask(bot.id, task.id, firstOpen) },
          ...(task.historySessionId && directory ? [{
            id: 'earlier', label: t('activity.task.earlierChat'), icon: MessageSquare,
            onSelect: () => { onLeave(); directory.open(task.historySessionId!); },
          }] : []),
        ])}
      >
        {lead}
        <span className="mid">
          <b>{task.title}</b>
          {sub && <span className="sub">{sub}</span>}
        </span>
        <span className="r">
          {right}
          {open ? <ChevronDown className="chev" size={ICON_SIZE_SMALL} aria-hidden /> : <ChevronRight className="chev" size={ICON_SIZE_SMALL} aria-hidden />}
        </span>
      </button>
      {!open && chips.length > 0 && <Chips chips={chips} className="in-row" onLeave={onLeave} />}
      {open && <TaskTimeline botId={bot.id} task={task} now={now} onLeave={onLeave} />}
    </div>
  );
}

function TaskTimeline({ botId, task, now, onLeave }: {
  botId: string;
  task: PaTaskSummary;
  now: number;
  onLeave: () => void;
}) {
  const t = useT();
  const detail = useBotTask(botId, task.id);
  if (!detail) return <p className="av-empty" data-testid="activity-timeline-loading">{t('activity.timeline.loading')}</p>;
  const model = taskTimeline(detail);
  const finished = task.state === 'done' || task.state === 'failed' || task.state === 'cancelled';
  const from = startedLine(detail, t);
  const timing = finished
    ? task.finishedAt !== null ? t('activity.took').replace('{time}', elapsed(task.finishedAt - task.startedAt)) : null
    : t('activity.running').replace('{time}', elapsed(now - task.startedAt));
  const empty = model.steps.length === 0 && model.loose.length === 0 && !model.outcome;
  return (
    <div className="av-tl-wrap" data-testid={`activity-timeline-${task.id}`}>
      <div className="av-from">{[from, timing].filter(Boolean).join(' · ')}</div>
      <div className="av-tl">
        {model.steps.map(step => {
          const time = stepTime(step, t);
          return (
            <div key={step.index} className={`av-step ${step.status}`} data-testid={`activity-step-${step.index}`}>
              {step.status === 'done' ? <CircleCheck aria-hidden />
                : step.status === 'current' ? <CircleDot aria-hidden />
                : <CircleDashed aria-hidden />}
              <div className="b">
                <div className="t">
                  <span>{step.index + 1}. {step.title}</span>
                  {time && <span className="at">{time}</span>}
                </div>
                {step.nodes.map(node => <TimelineNodeView key={node.id} node={node} now={now} onLeave={onLeave} />)}
              </div>
            </div>
          );
        })}
        {model.loose.length > 0 && (
          <div className="av-loose" data-testid="activity-loose">
            {model.loose.map(node => <TimelineNodeView key={node.id} node={node} now={now} onLeave={onLeave} />)}
          </div>
        )}
        {model.outcome && (
          <div className={`av-out${model.outcome.outcome === 'failed' ? ' bad' : ''}`} data-testid="activity-outcome">
            <Flag size={ICON_SIZE_SMALL} aria-hidden />
            <div>
              <span><b>{t(model.outcome.outcome === 'failed' ? 'activity.outcome.failed' : 'activity.outcome')}</b> {model.outcome.summary}</span>
              <Chips chips={artifactChips(model.outcome.artifacts, t)} onLeave={onLeave} />
            </div>
          </div>
        )}
        {empty && <p className="av-empty">{t('activity.timeline.empty')}</p>}
      </div>
    </div>
  );
}

function TimelineNodeView({ node, now, onLeave }: { node: TimelineNode; now: number; onLeave: () => void }) {
  return node.kind === 'worker'
    ? <WorkerBlock node={node} onLeave={onLeave} />
    : <EntryLine node={node} now={now} onLeave={onLeave} />;
}

function WorkerBlock({ node, onLeave }: { node: WorkerNode; onLeave: () => void }) {
  const t = useT();
  const directory = useSessionDirectory();
  const agents = useBotAgents();
  const openContextMenu = useContextMenu();
  const session: Session | undefined = directory?.find(node.sessionId);
  const agentId = node.start?.agentId ?? null;
  const agentName = (agentId ? agents.find(agent => agent.id === agentId)?.name : null) ?? session?.agent_name ?? null;
  const state = workerNodeState(node, session?.status);
  // A Worker started without an effort runs at its Agent's default.
  const effort = node.start ? capital(node.start.effort) || t('activity.worker.defaultEffort') : null;
  const meta = [agentName, effort, node.start?.followUp ? t('activity.worker.followUp') : null]
    .filter(Boolean).join(' · ');
  const open = () => { onLeave(); directory?.open(node.sessionId); };
  const chips = factChips(node.result?.facts, t);
  return (
    <>
      <button
        type="button"
        className="av-wk"
        data-testid={`activity-worker-${node.sessionId}`}
        data-state={state}
        title={t('activity.worker.open')}
        disabled={!directory}
        onClick={open}
        onContextMenu={event => {
          if (!directory) return;
          openContextMenu(event, workerLineMenuEntries({
            title: node.title || session?.name || t('coding.session.untitled'),
            side: directory.otherSide ?? 'right',
            onOpenBeside: open,
            onOpenHere: () => { onLeave(); (directory.openHere ?? directory.open)(node.sessionId); },
          }, t));
        }}
      >
        <AgentLogo proxy={session?.proxy_plugin_id ?? null} fallback={agentName ?? node.title} size={16} />
        <b>{node.title || session?.name}</b>
        {meta && <span className="m">{meta}</span>}
        <span className="cs-state" data-state={state}>{t(`chatStatus.worker.${state}`)}</span>
      </button>
      {node.result?.summary && (
        <div className="av-res">
          <CornerDownRight size={ICON_SIZE_SMALL} aria-hidden />
          <span>{node.result.summary}</span>
        </div>
      )}
      {chips.length > 0 && <Chips chips={chips} onLeave={onLeave} onOpenFiles={directory ? open : undefined} />}
      {node.notes.map(note => <EntryLine key={note.id} node={{ kind: 'entry', id: note.id, at: note.at, entry: note, stepIndex: undefined }} now={0} onLeave={onLeave} />)}
    </>
  );
}

function EntryLine({ node, now, onLeave }: { node: EntryNode; now: number; onLeave: () => void }) {
  const t = useT();
  const actions = useActivityActions();
  const entry = node.entry;
  const at = formatTime(entry.at);
  switch (entry.kind) {
    case 'approval': {
      const Icon = entry.decision === 'denied' ? ShieldX : entry.decision === 'answered' ? MessageSquareReply : ShieldCheck;
      const text = t(`activity.approval.${entry.decision}`).replace('{command}', entry.command || t('activity.approval.request'));
      return (
        <div className={`av-ok ${entry.decision}`} data-testid="activity-approval">
          <Icon size={ICON_SIZE_SMALL} aria-hidden />
          <span>
            {text}
            {entry.workerTitle ? ` ${t('activity.approval.for').replace('{worker}', entry.workerTitle)}` : ''}
            <small> · {at}</small>
          </span>
        </div>
      );
    }
    case 'worker.stalled':
      return (
        <div className="av-ok stalled">
          <Hourglass size={ICON_SIZE_SMALL} aria-hidden />
          <span>{entry.title} · {t('activity.worker.stalled').replace('{n}', String(entry.minutes))}<small> · {at}</small></span>
        </div>
      );
    case 'followup': {
      const label = t(`activity.followup.${entry.status}`);
      const openIt = entry.automationId && actions?.openAutomation
        ? () => { onLeave(); actions.openAutomation!(entry.automationId!, entry.note); }
        : null;
      const body = (
        <>
          <CalendarClock size={ICON_SIZE_SMALL} aria-hidden />
          <span>{label} <b>{entry.note || t('activity.followup.untitled')}</b> · {dueWhen(entry.dueAt, now || Date.now(), t)}</span>
        </>
      );
      return openIt
        ? <button type="button" className="av-res sched" data-testid="activity-followup" onClick={openIt}>{body}</button>
        : <div className="av-res sched" data-testid="activity-followup">{body}</div>;
    }
    case 'ask':
      return (
        <div className="av-res">
          <MessageCircleQuestion size={ICON_SIZE_SMALL} aria-hidden />
          <span>
            {entry.status === 'answered' && entry.answer !== undefined
              ? t('activity.ask.answered').replace('{answer}', entry.answer).replace('{question}', entry.question)
              : t(entry.status === 'closed' ? 'activity.ask.closed' : 'activity.ask.open').replace('{question}', entry.question)}
          </span>
        </div>
      );
    case 'trigger':
      return (
        <div className="av-res">
          {entry.by === 'connector' ? <Plug size={ICON_SIZE_SMALL} aria-hidden /> : <CalendarClock size={ICON_SIZE_SMALL} aria-hidden />}
          <span>{entry.name}{entry.detail ? ` · ${entry.detail.split(/[._-]+/).filter(Boolean).join(' ')}` : ''}<small> · {at}</small></span>
        </div>
      );
    case 'message':
      return (
        <div className="av-res">
          <MessageSquare size={ICON_SIZE_SMALL} aria-hidden />
          <span>{t('activity.message').replace('{text}', entry.text)}<small> · {at}</small></span>
        </div>
      );
    case 'memory':
      return (
        <div className="av-res" data-testid="activity-memory-entry">
          <Brain size={ICON_SIZE_SMALL} aria-hidden />
          <span>{t('activity.memory').replace('{files}', entry.files.map(file => file.path).join(', '))}<small> · {at}</small></span>
        </div>
      );
  }
}

function Chips({ chips, className, onLeave, onOpenFiles }: {
  chips: ResultChip[];
  className?: string;
  onLeave: () => void;
  /** The files chip opens the Worker that changed them. */
  onOpenFiles?: () => void;
}) {
  const actions = useActivityActions();
  if (chips.length === 0) return null;
  return (
    <div className={`av-chips${className ? ` ${className}` : ''}`}>
      {chips.map(chip => {
        const icon = chip.kind === 'files' ? <FileDiff size={ICON_SIZE_SMALL} aria-hidden />
          : chip.kind === 'link' ? <GitPullRequest size={ICON_SIZE_SMALL} aria-hidden />
          : chip.kind === 'automation' ? <CalendarClock size={ICON_SIZE_SMALL} aria-hidden />
          : chip.kind === 'connector' ? <Plug size={ICON_SIZE_SMALL} aria-hidden />
          : chip.tone === 'running' ? <LoaderCircle size={ICON_SIZE_SMALL} aria-hidden />
          : chip.tone === 'bad' ? <CircleX size={ICON_SIZE_SMALL} aria-hidden />
          : <CircleCheck size={ICON_SIZE_SMALL} aria-hidden />;
        const onClick = chip.url
          ? (event: React.MouseEvent) => {
            onLeave();
            // Option-click: the OS default browser (links/external-link-click.ts).
            if (handleUrlClick(event.nativeEvent, chip.url)) return;
            if (actions?.openUrl) actions.openUrl(chip.url!, event.metaKey); else window.open(chip.url, '_blank', 'noopener');
          }
          : chip.kind === 'files' && onOpenFiles ? onOpenFiles : undefined;
        return onClick ? (
          <button key={chip.key} type="button" className="av-chip" data-tone={chip.tone} title={chip.title} onClick={onClick}>
            {icon}{chip.label}
          </button>
        ) : (
          <span key={chip.key} className="av-chip" data-tone={chip.tone} title={chip.title}>{icon}{chip.label}</span>
        );
      })}
    </div>
  );
}

// ─── Watching ───────────────────────────────────────────────────────────────

function WatchRow({ botId, item, now, onLeave }: { botId: string; item: PaWatchItem; now: number; onLeave: () => void }) {
  const t = useT();
  const actions = useActivityActions();
  const open = item.kind === 'automation'
    ? actions?.openAutomation ? () => actions.openAutomation!(item.id, item.title) : null
    : actions?.openConnector ? () => actions.openConnector!(botId, item.id, item.title) : null;
  const tip = [
    item.nextRunAt !== null ? t('activity.watch.next').replace('{time}', dueWhen(item.nextRunAt, now, t)) : null,
    item.lastFiredAt !== null ? t('activity.watch.last').replace('{time}', when(item.lastFiredAt, now, t)) : null,
  ].filter(Boolean).join(' · ');
  const body = (
    <>
      {item.kind === 'automation' ? <CalendarClock size={ICON_SIZE_SMALL} aria-hidden /> : <Plug size={ICON_SIZE_SMALL} aria-hidden />}
      <span className="tx">{item.title}</span>
      <span className="r">{item.status === 'paused' ? t('activity.watch.paused') : item.detail}</span>
    </>
  );
  return open ? (
    <button type="button" className="av-line click" data-testid={`activity-watch-${item.id}`} title={tip || undefined}
            onClick={() => { onLeave(); open(); }}>
      {body}
    </button>
  ) : (
    <div className="av-line" data-testid={`activity-watch-${item.id}`} title={tip || undefined}>{body}</div>
  );
}

// ─── The task card in the conversation ──────────────────────────────────────

/**
 * "Task started" in the bot's conversation (mockup task card): its title,
 * step progress and state, and Timeline › to show it in the Activity. A task
 * the Activity does not list (or before it is read) shows its title only.
 */
export function TaskCard({ botId, taskId, title, at }: {
  botId: string;
  taskId: string | null;
  title: string;
  at: number;
}) {
  const t = useT();
  const view = useBotActivity(botId);
  const task = taskId ? [...(view?.working ?? []), ...(view?.done ?? [])].find(entry => entry.id === taskId) ?? null : null;
  const finished = task ? task.state === 'done' || task.state === 'failed' || task.state === 'cancelled' : false;
  const now = useNow(!!task && !finished);
  const bar = task ? stepBar(task) : [];
  const step = task?.currentStep ? task.currentStep : null;
  const state = task ? t(`activity.task.state.${task.state}`) : null;
  const time = task
    ? finished
      ? task.finishedAt !== null ? t('activity.took').replace('{time}', elapsed(task.finishedAt - task.startedAt)) : null
      : elapsed(now - task.startedAt)
    : null;
  const body = (
    <>
      <span className="tk-ic" aria-hidden><ListChecks /></span>
      <span className="tk-b">
        <span className="tk-l">{t('activity.card.started').replace('{time}', formatTime(at))}</span>
        <b>{task?.title || title}</b>
        {step && (
          <span className="tk-p">
            {bar.length > 0 && (
              <span className="tk-bar" aria-hidden>{bar.map((part, index) => <i key={index} className={part} />)}</span>
            )}
            <span className="tk-step">{t('activity.step')
              .replace('{n}', String(step.index)).replace('{total}', String(step.total)).replace('{title}', step.title)}</span>
          </span>
        )}
      </span>
      {task && (
        <span className="tk-r">
          <span className="cs-state" data-state={task.state === 'needs_you' ? 'needs-you' : task.state === 'cancelled' ? 'stopped' : task.state}>
            {[state, time].filter(Boolean).join(' · ')}
          </span>
          <span className="tk-open">{t('activity.card.timeline')}<ChevronRight size={ICON_SIZE_SMALL} aria-hidden /></span>
        </span>
      )}
    </>
  );
  return (
    <div className="taskc" data-testid="bot-task-card" data-task={taskId ?? undefined}>
      {task ? (
        <button type="button" className="taskc-in" onClick={() => showTask(botId, task.id)}>{body}</button>
      ) : (
        <div className="taskc-in">{body}</div>
      )}
    </div>
  );
}

// ─── Pinned ─────────────────────────────────────────────────────────────────

/** The Activity pinned as a tab beside the bot's conversation
 *  ("Activity · <bot name>"); Unpin closes the tab. */
export function BotActivityTab({ sessionId, onUnpin }: { sessionId: string; onUnpin: () => void }) {
  const t = useT();
  const bot = useBotForSession(sessionId);
  const view = useBotActivity(bot?.id ?? null);
  const failed = useBotActivityFailed(bot?.id ?? null);
  const directory = useSessionDirectory();
  if (!bot || !view) {
    return (
      <div className="bot-activity-page" data-testid="bot-activity-tab">
        <p className="av-empty">{t(bot && !failed ? 'activity.loading' : 'activity.unavailable')}</p>
      </div>
    );
  }
  return (
    <div className="bot-activity-page" data-testid="bot-activity-tab">
      <BotActivityView
        bot={bot}
        view={view}
        variant="pinned"
        onUnpin={onUnpin}
        onShowConversation={bot.sessionId && directory ? () => directory.open(bot.sessionId!) : undefined}
      />
    </div>
  );
}
