/**
 * Bots (wire.bots_v1, docs/remote-bots.md) in Remote Web: the Bots section
 * above the conversation list, the bot's avatar (its icon in a tile tinted
 * with its colour, as on desktop), the Activity pill, the bot's open
 * questions above the composer, and the IM additions to its transcript
 * (messages on their way, "Seen" / "Working on it…", the bot's notes).
 */

import { useState, type CSSProperties, type ReactNode } from 'react';
import {
  Activity, Bell, BookOpen, Bot, Brain, Briefcase, Bug, Calendar, CalendarClock, ChartBar, ChartLine, CheckCheck,
  CircleAlert, ClipboardList, Clock, Cloud, Code, Compass, Database, FileText, FlaskConical, Gauge, GitBranch,
  GitPullRequest, Globe, Hammer, Inbox, Languages, Library, Lightbulb, ListChecks, Mail, Megaphone,
  MessageSquare, Microscope, Newspaper, Notebook, Palette, Radar, Rocket, Server, Shield, ShieldCheck,
  Sparkles, Target, Telescope, Terminal, Users, Wallet, Wrench, type LucideIcon,
} from 'lucide-react';
import { MarkdownText, UserMessage, type MsgItem, type TranscriptExtra, type TranscriptItem } from '@gian/chat-ui';
import { BOT_COLORS, DEFAULT_BOT_ICON, defaultBotColor, type BotColor, type BotIcon } from '@gian/shared';
import type { BotsReadResult, RemoteBot } from '@gian/remote-protocol';
import {
  botPartItem, botPillParts, botStateLabelKey, botsState, transcriptBotIds, visibleBots,
} from '../controller/bots.js';
import { mutationsEnabled, type BotLocalSend } from '../controller/types.js';
import { useT } from '../i18n/index.js';
import { useRemoteActions, useRemoteState } from './controller-context.js';
import { formatClock, formatRelativeTime } from './format.js';
import { Icon } from './icons.js';
import { useViewportMode } from './viewport.js';

/** The Lucide glyph for each bot icon (@gian/shared BOT_ICONS), as desktop. */
const BOT_GLYPHS: Record<BotIcon, LucideIcon> = {
  bot: Bot, sparkles: Sparkles, brain: Brain, inbox: Inbox, mail: Mail, 'message-square': MessageSquare,
  megaphone: Megaphone, bell: Bell, 'git-branch': GitBranch, 'git-pull-request': GitPullRequest, code: Code,
  terminal: Terminal, bug: Bug, wrench: Wrench, hammer: Hammer, rocket: Rocket, shield: Shield,
  'shield-check': ShieldCheck, 'flask-conical': FlaskConical, microscope: Microscope, telescope: Telescope,
  'book-open': BookOpen, library: Library, notebook: Notebook, 'file-text': FileText, newspaper: Newspaper,
  calendar: Calendar, 'calendar-clock': CalendarClock, clock: Clock, 'list-checks': ListChecks,
  'clipboard-list': ClipboardList, 'chart-line': ChartLine, 'chart-bar': ChartBar, gauge: Gauge,
  activity: Activity, radar: Radar, database: Database, server: Server, cloud: Cloud, globe: Globe,
  compass: Compass, target: Target, briefcase: Briefcase, wallet: Wallet, users: Users, palette: Palette,
  lightbulb: Lightbulb, languages: Languages,
};

/** A bot icon's glyph alone (pickers). */
export function BotGlyph({ icon, size = 16 }: { icon: string; size?: number }) {
  const Glyph = BOT_GLYPHS[icon in BOT_GLYPHS ? icon as BotIcon : DEFAULT_BOT_ICON];
  return <Glyph size={size} aria-hidden />;
}

export function BotAvatar({ bot, size = 20 }: { bot: Pick<RemoteBot, 'id' | 'name' | 'icon' | 'color'>; size?: number }) {
  const icon: BotIcon = bot.icon in BOT_GLYPHS ? bot.icon as BotIcon : DEFAULT_BOT_ICON;
  const color: BotColor = (BOT_COLORS as readonly string[]).includes(bot.color) ? bot.color as BotColor : defaultBotColor(bot.id);
  const Glyph = BOT_GLYPHS[icon];
  return (
    <span className="rw-bot-avatar" style={{ '--bot-size': `${size}px` } as CSSProperties}
      role="img" aria-label={bot.name} data-icon={icon} data-color={color}>
      <Glyph size={Math.round(size * 0.62)} strokeWidth={size < 20 ? 2 : 1.75} aria-hidden />
    </span>
  );
}

/** "2 running · 1 needs you · watching 3"; nothing when there is nothing. */
export function BotPill({ bot, inline = false }: { bot: RemoteBot; inline?: boolean }) {
  const t = useT();
  const parts = botPillParts(bot);
  if (parts.length === 0) return null;
  const tone = parts[0]?.tone ?? 'idle';
  return (
    <span className={`rw-bot-pill ${tone}${inline ? ' inline' : ''}`} data-testid="rw-bot-pill">
      {parts.map((part, index) => (
        <span key={part.key} className={`rw-bot-pill-part${part.tone ? ` ${part.tone}` : ''}`}>
          {index > 0 && <span className="rw-bot-pill-sep" aria-hidden="true">·</span>}
          {t(part.key, part.vars)}
        </span>
      ))}
    </span>
  );
}

function BotRow({ bot }: { bot: RemoteBot }) {
  const t = useT();
  const state = useRemoteState();
  const actions = useRemoteActions();
  const mode = useViewportMode();
  const active = state.view.kind === 'chat' && bot.session_id !== null && state.view.sessionId === bot.session_id;
  const word = botStateLabelKey(bot);
  const manageable = botsState(state).management === true && typeof actions.openBot === 'function';
  const openable = bot.session_id !== null || manageable;
  const open = () => {
    if (!bot.session_id) {
      // Not ready yet: with management its page says why and holds its settings.
      if (manageable) actions.openBot?.(bot.id, 'activity', 'bots');
      return;
    }
    actions.selectSession(bot.session_id);
    if (mode === 'narrow') actions.openMobilePage('chat');
  };
  const tone = bot.state === 'needs_you' ? 'need' : bot.state === 'working' ? 'work' : bot.state === 'failed' ? 'fail' : 'idle';
  return (
    <div
      className={`rw-row rw-bot-row${active ? ' active' : ''}${openable ? '' : ' disabled'}`}
      role="button"
      tabIndex={openable ? 0 : -1}
      aria-disabled={openable ? undefined : true}
      aria-current={active ? 'page' : undefined}
      aria-label={[bot.name, word ? t(word) : null].filter(Boolean).join(' — ')}
      data-bot-id={bot.id}
      onClick={open}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          open();
        }
      }}
    >
      <BotAvatar bot={bot} size={22} />
      <span className="rw-row-main">
        <span className="rw-row-title">{bot.name}</span>
        {bot.agent && <span className="rw-row-sub">{bot.agent.name}</span>}
      </span>
      <span className="rw-row-side rw-bot-side">
        {word
          ? <span className={`rw-bot-word ${tone}`}>{t(word)}</span>
          : <span className="rw-row-time">{formatRelativeTime(bot.last_activity_at)}</span>}
      </span>
    </div>
  );
}

const BOTS_COLLAPSED_KEY = 'gian.remote.rail.bots.collapsed';

function storedCollapsed(): boolean {
  try { return localStorage.getItem(BOTS_COLLAPSED_KEY) === '1'; } catch { return false; }
}

/** The Bots section at the top of the conversation list. */
export function BotsSection() {
  const t = useT();
  const state = useRemoteState();
  const actions = useRemoteActions();
  const bots = visibleBots(state);
  const [collapsed, setCollapsed] = useState(storedCollapsed);
  const manageable = botsState(state).management === true && typeof actions.openBots === 'function';
  // With management the section stays (empty) so a first bot can be made.
  if (bots.length === 0 && !(manageable && botsState(state).enabled)) return null;
  const toggle = () => setCollapsed((current) => {
    try { localStorage.setItem(BOTS_COLLAPSED_KEY, current ? '0' : '1'); } catch { /* not essential */ }
    return !current;
  });
  const head = (
      <div
        className={`rw-group-head${collapsed ? '' : ' open'}`}
        role="button"
        tabIndex={0}
        aria-expanded={!collapsed}
        onClick={toggle}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            toggle();
          }
        }}
      >
        <span className="rw-group-caret" aria-hidden="true">
          <Icon name={collapsed ? 'caret-right' : 'caret-down'} size={11} />
        </span>
        <span className="rw-group-name">{t('bots.section')}</span>
        {collapsed && <span className="rw-group-count">{bots.length}</span>}
      </div>
  );
  return (
    <div className="rw-group rw-bots" data-testid="rw-bots">
      {manageable ? (
        <div className="rw-bots-head">
          {head}
          <button type="button" className="rw-bots-act" title={t('botm.list.manage')} aria-label={t('botm.list.manage')}
            data-testid="rw-bots-manage" onClick={() => actions.openBots?.()}>
            <Icon name="settings" size={14} />
          </button>
          <button type="button" className="rw-bots-act" title={t('botm.new.title')} aria-label={t('botm.new.title')}
            data-testid="rw-bots-new" onClick={() => actions.openNewBot?.()}>
            <Icon name="plus" size={14} />
          </button>
        </div>
      ) : head}
      {!collapsed && bots.map(bot => <BotRow key={bot.id} bot={bot} />)}
    </div>
  );
}

/** Above a bot's composer: its open questions to the owner. */
export function BotAsks({ bot, detail }: { bot: RemoteBot; detail: BotsReadResult | undefined }) {
  const asks = detail?.asks ?? [];
  if (asks.length === 0) return null;
  return (
    <div className="rw-bot-asks" data-testid="rw-bot-asks">
      {asks.map(ask => <AskCard key={ask.id} bot={bot} ask={ask} />)}
    </div>
  );
}

function AskCard({ bot, ask }: { bot: RemoteBot; ask: BotsReadResult['asks'][number] }) {
  const t = useT();
  const state = useRemoteState();
  const actions = useRemoteActions();
  const mode = useViewportMode();
  const [answer, setAnswer] = useState('');
  const answering = botsState(state).answering[ask.id];
  const busy = answering?.phase === 'pending' || !mutationsEnabled(state.connection);
  const submit = (value: string) => {
    const text = value.trim();
    if (!text || busy) return;
    actions.answerBotAsk?.(bot.id, ask.id, text);
    setAnswer('');
  };
  return (
    <div className="rw-bot-ask" role="group" aria-label={t('bots.ask.head')} data-testid={`rw-bot-ask-${ask.id}`}>
      <div className="rw-bot-ask-head">
        <BotAvatar bot={bot} size={16} />
        <span>{t('bots.ask.head')}</span>
        {ask.task_title && <span className="rw-bot-ask-task">{t('bots.ask.about', { task: ask.task_title })}</span>}
      </div>
      <p className="rw-bot-ask-question"><MarkdownText linksOnly>{ask.question}</MarkdownText></p>
      {ask.options.length > 0 && (
        <div className="rw-bot-ask-options">
          {ask.options.map(option => (
            <button key={option} type="button" className="btn xs secondary" disabled={busy} onClick={() => submit(option)}>
              {option}
            </button>
          ))}
        </div>
      )}
      <form className="rw-bot-ask-form" onSubmit={(event) => { event.preventDefault(); submit(answer); }}>
        <input
          className="rw-bot-ask-input"
          value={answer}
          maxLength={8000}
          placeholder={t('bots.ask.placeholder')}
          aria-label={t('bots.ask.placeholder')}
          onChange={(event) => setAnswer(event.target.value)}
        />
        {ask.session_id && (
          <button type="button" className="btn xs ghost" onClick={() => {
            actions.selectSession(ask.session_id!);
            if (mode === 'narrow') actions.openMobilePage('chat');
          }}>
            {t('bots.ask.openWorker')}
          </button>
        )}
        <button type="submit" className="btn xs primary" disabled={busy || !answer.trim()}>{t('bots.ask.answer')}</button>
      </form>
      {answering?.phase === 'failed' && (
        <div className="rw-bot-ask-error" role="alert">{answering.error || t('bots.ask.failed')}</div>
      )}
    </div>
  );
}

/** "Seen 14:02" under the owner's last delivered message, or "Working on it…". */
export function BotMessageStatus({ working, seenAt }: { working: boolean; seenAt: number | null }) {
  const t = useT();
  if (working) {
    return (
      <div className="rw-me-st work" data-testid="rw-bot-message-status">
        <i aria-hidden="true" />
        {t('bots.message.working')}
      </div>
    );
  }
  if (seenAt === null) return null;
  return (
    <div className="rw-me-st seen" data-testid="rw-bot-message-status">
      <CheckCheck size={14} aria-hidden />
      {t('bots.message.seen', { time: formatClock(seenAt) })}
    </div>
  );
}

/**
 * What the bot chat adds to its transcript: the owner's messages on their
 * way (Sending, Sent, Not delivered, Cancelled) and the bot's record lines
 * the transcript does not carry, each at its time. Anything the loaded
 * transcript already shows (same bot event id) is left out, and notes older
 * than the loaded history wait until it is loaded.
 */
export function botTranscriptExtras(input: {
  bot: RemoteBot;
  detail: BotsReadResult | undefined;
  local: BotLocalSend[];
  items: TranscriptItem[];
  hasOlder: boolean;
  labels: { sending: string; sent: string; failed: string; cancelled: string; retry: string };
  onRetry: (message: { text: string; key: string }) => void;
}): TranscriptExtra[] {
  const shown = transcriptBotIds(input.items);
  const oldest = input.items.reduce((min, item) => Math.min(min, item.ts), Number.POSITIVE_INFINITY);
  const extras: TranscriptExtra[] = [];
  for (const note of input.detail?.notes ?? []) {
    if (shown.has(note.part.id)) continue;
    if (input.hasOlder && note.at < oldest) continue;
    const row = botPartItem(note.part, { id: `bot-note:${note.part.id}`, ts: note.at, turn: 0 }, 'claude');
    if (row.kind !== 'status') continue;
    extras.push({
      id: row.id,
      afterTs: note.at,
      node: (
        <div
          className={`event-line${row.targetSessionId ? ' has-target' : ''}`}
          data-testid="event-line"
          {...(row.targetSessionId ? { 'data-target-session': row.targetSessionId, role: 'button', tabIndex: 0 } : {})}
        >
          <span className="event-tag">{row.tag}</span>
          <span className="event-text"><MarkdownText linksOnly>{row.text}</MarkdownText></span>
        </div>
      ),
    });
  }
  const bubble = (id: string, text: string, at: number, status: ReactNode, pending = false) => {
    const item: MsgItem = { kind: 'user', id, text, exec: 'claude', ts: at, turn: 0, ...(pending ? { pending: true } : {}) };
    extras.push({ id, afterTs: at, node: <UserMessage item={item} sendStatus={status} /> });
  };
  const hostKeys = new Set<string>();
  for (const message of input.detail?.pending ?? []) {
    hostKeys.add(message.id);
    if (shown.has(message.id)) continue;
    const status = message.state === 'failed' ? (
      <div className="rw-me-st failed" data-testid="rw-bot-message-failed">
        <CircleAlert size={14} aria-hidden />
        <span>{input.labels.failed}{message.error ? ` · ${message.error}` : ''}</span>
        <button type="button" className="rw-me-st-retry" onClick={() => input.onRetry({ text: message.text, key: message.id })}>
          {input.labels.retry}
        </button>
      </div>
    ) : message.state === 'cancelled'
      ? <div className="rw-me-st" data-testid="rw-bot-message-cancelled">{input.labels.cancelled}</div>
      : <div className="rw-me-st sent" data-testid="rw-bot-message-sent">{input.labels.sent}</div>;
    bubble(`bot-send:${message.id}`, message.text, message.created_at, status);
  }
  for (const message of input.local) {
    if (hostKeys.has(message.key)) continue;
    const status = message.state === 'failed' ? (
      <div className="rw-me-st failed" data-testid="rw-bot-message-failed">
        <CircleAlert size={14} aria-hidden />
        <span>{input.labels.failed}{message.error ? ` · ${message.error}` : ''}</span>
        <button type="button" className="rw-me-st-retry" onClick={() => input.onRetry({ text: message.text, key: message.key })}>
          {input.labels.retry}
        </button>
      </div>
    ) : <div className="rw-me-st" data-testid="rw-bot-message-sending">{input.labels.sending}</div>;
    bubble(`bot-local:${message.key}`, message.text, message.at, status, message.state === 'sending');
  }
  return extras;
}
