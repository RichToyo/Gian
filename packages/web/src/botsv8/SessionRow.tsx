/**
 * The 0.7.2 session row (moved from the retired `components/SessionsSidebar`,
 * F2): Agent logo, title with its markers (remote, delegated, pinned,
 * schedule), "Agent · place · branch", and at the row end the state word
 * over the age, or the 0.7.2 quick actions — **Allow / Deny** on a Needs-you
 * row whose request can be decided here, and **✓ Done with it** on a Later
 * row. The Bots & Sessions sidebar uses it for its repo children and its
 * flat filtered lists (PRD §5.2).
 */
import { ICON_SIZE_SMALL } from '@gian/chat-ui';
import { AlarmClock, Check, Compass, GlobeCode, GlobeX, Pin, Timer } from 'lucide-react';
import type { ApprovalDecision, ProductExecutor, Session } from '@gian/shared';
import { AgentLogo } from '../components/AgentLogo.js';
import { useChatRowMenu } from '../components/chat-row-menu.js';
import { useRemoteEnvironmentConnected } from '../controllers/use-remote-environments.js';
import { usePendingApprovalFor, type PendingApprovalRecord } from '../controllers/pending-approvals.js';
import { useScheduledSessionIds } from '../controllers/use-schedules.js';
import { useT } from '../i18n/index.js';
import { useOperationDispatchOptional, useSessionOperationPending } from '../operations/use-operations.js';
import { formatRemindAt, isQuietSession } from '../presentation/messages-inbox.js';
import { relTime } from '../views/session-list-status.js';
// Registers approval.resolve for the Needs-you row's Allow / Deny.
import '../operations/approval.js';
// Registers session.setLater for the Later row's "Done with it".
import '../operations/session.js';
import '../styles/chat-list.css';

export interface RowState { label: string; tone: 'work' | 'need' | 'done' | 'fail' | 'idle' }

/** The chat's own state, the same four as its tab's dot (owner 2026-12-05):
 *  Running, Needs you (pending), Failed, and Done while unread. Nothing
 *  else, never "Idle". Reading changes only Done; see `canMarkUnread`. */
export function sessionRowState(session: Session, active: boolean, t: (key: string) => string): RowState | null {
  // A conversation the owner didn't start (a bot's Worker): waiting on its
  // bot or parent reads as running, and it is never unread.
  const quiet = isQuietSession(session);
  if (session.status === 'running' || (quiet && session.status === 'pending')) return { label: t('chats.state.running'), tone: 'work' };
  if (session.status === 'pending') return { label: t('chats.state.needsYou'), tone: 'need' };
  if (session.status === 'error') return { label: t('chats.state.failed'), tone: 'fail' };
  if (session.status === 'done' && session.unread === 1 && !active && !quiet) return { label: t('chats.state.done'), tone: 'done' };
  return null;
}

/** "Codex · gian-web · fix/login" (owner 2026-12-05): the Agent, where the
 *  chat lives (its bot or repo), and the branch. */
export function sessionRowSubtitle(session: Session, place?: string | null): string {
  return [
    session.agent_name || session.executor,
    place,
    session.branch,
  ].filter(Boolean).join(' · ');
}

/** The Agent's own option for allowing once / denying a pending request,
 *  never widened to "always"; null when it has options but none fits. */
function nativeChoice(record: PendingApprovalRecord, decision: 'allow' | 'deny'): string | null | undefined {
  const options = record.native_options ?? [];
  if (options.length === 0) return undefined;
  const found = decision === 'allow'
    ? options.find(option => option.kind === 'allow_once')
      ?? options.find(option => option.kind === 'approved' || option.optionId === 'approved')
    : options.find(option => option.kind === 'reject_once')
      ?? options.find(option => option.kind === 'rejected' || option.optionId === 'rejected');
  return found ? found.optionId : null;
}

export function SessionRow({
  session, active, delegatedCaller, onSelect, onPin, onArchive,
  testIdSuffix = '', avatar, subtitle, place, state, child = false, needsYou = false, later = false,
}: {
  /** Replaces the Agent logo (an assistant's chat shows the assistant). */
  avatar?: React.ReactNode;
  /** Second line; defaults to "Agent · place · branch". */
  subtitle?: React.ReactNode;
  /** Where the chat lives (bot or repo) for the default subtitle. */
  place?: string | null;
  /** Status word; defaults to the chat's own state. */
  state?: RowState | null;
  /** Indented under its repo or bot. */
  child?: boolean;
  /** The Needs-you copy: the request's command in the subtitle, and
   *  Allow / Deny right on the row when the request can be decided here. */
  needsYou?: boolean;
  /** The Later copy: its reminder time and a ✓ "Done with it" that takes
   *  it out of Later. */
  later?: boolean;
  session: Session;
  /** Distinguishes a second row for the same chat (the Needs you copy). */
  testIdSuffix?: string;
  active: boolean;
  /** Hover-card context — the owning Repo's name. */
  workspaceName?: string;
  /** This session CREATED at least one child via the Gian MCP session.create
   *  tool (derived from the children's created_by_session_id FKs). */
  delegatedCaller?: boolean;
  onSelect: () => void;
  onPin: (pinned: boolean) => void;
  onArchive: () => void;
}) {
  const t = useT();
  const pinned = session.pinned_at != null;
  const menu = useChatRowMenu(session, { pinned, onPin, onArchive });
  // Row-end timer glyph (2026-09-15 owner): the session owns at least one
  // live (active/paused) Schedule.
  const hasSchedule = useScheduledSessionIds().has(session.id);
  // Remote Control glyph: the session executes on a paired remote
  // environment. `undefined` (unhydrated/unknown) reads as connected — the
  // disconnected glyph never shows on a guess.
  const remoteEnvironmentId = session.remote_execution?.environment_id;
  const remoteConnected = useRemoteEnvironmentConnected(remoteEnvironmentId);
  const remoteDisconnected = remoteEnvironmentId !== undefined && remoteConnected === false;
  // Destructive-delete rule (proposal §5): the row stays visible with a
  // pending affordance until the canonical session:deleted removes it.
  const deleting = useSessionOperationPending(session.id, 'session.delete');
  const request = usePendingApprovalFor(needsYou ? session.id : '');
  const dispatch = useOperationDispatchOptional();
  const unread = session.unread === 1 && !active && !isQuietSession(session);
  const shownState = state === undefined ? sessionRowState(session, active, t) : state;
  const agentName = session.agent_name || session.executor;
  const asking = needsYou && request
    ? request.category === 'question'
      ? t('chats.needsYou.asks')
      : (request.command || request.title || '').split('\n')[0]!.trim()
    : '';
  const allowOption = request ? nativeChoice(request, 'allow') : undefined;
  const denyOption = request ? nativeChoice(request, 'deny') : undefined;
  const decidable = needsYou && !!request?.id && dispatch !== null
    && request.category !== 'question' && request.category !== 'exit_plan_mode'
    && allowOption !== null && denyOption !== null;
  const decide = (decision: ApprovalDecision, optionId: string | null | undefined) => {
    if (!request?.id) return;
    dispatch?.('approval.resolve', {
      sessionId: session.id,
      approvalId: request.id,
      decision,
      ...(optionId ? { nativeOptionId: optionId } : {}),
    });
  };
  const laterRow = later && !!session.later_at;
  const remindAt = laterRow && session.later_remind_at ? session.later_remind_at : null;
  const remindLabel = remindAt ? formatRemindAt(remindAt, new Date(), t) : '';
  const baseSub = subtitle ?? (asking
    ? <>{agentName} · {request?.category === 'question' ? asking : <code>{asking}</code>}</>
    : sessionRowSubtitle(session, place));
  // A Later row leads its second line with the reminder, so the title keeps
  // the row's width.
  const sub = remindAt ? (
    <>
      <span
        className="ri-remind"
        title={t('messages.later.reminder').replace('{time}', remindLabel)}
        data-testid={`session-remind-${session.id}`}
      >
        <AlarmClock size={11} aria-hidden />
        {remindLabel}
      </span>
      {baseSub ? <> · {baseSub}</> : null}
    </>
  ) : baseSub;
  return (
    <div
      className={`rail-item session-row${active ? ' active' : ''}${unread ? ' unread' : ''}${child ? ' child' : ''}${decidable ? ' deciding' : ''}${laterRow ? ' later-row' : ''}${deleting ? ' deleting' : ''}`}
      data-testid={`session-row-${session.id}${testIdSuffix}`}
      role="button"
      tabIndex={0}
      title={session.name || undefined}
      onClick={onSelect}
      onDoubleClick={menu.onDoubleClick}
      onContextMenu={menu.onContextMenu}
      onKeyDown={e => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect(); }
      }}
    >
      {/* The Agent the chat runs on (or the assistant), 20px like the mockup. */}
      <span
        className="ri-agent"
        title={session.agent_name || session.executor}
        aria-label={session.agent_name || session.executor}
        data-testid={`session-agent-${session.id}${testIdSuffix}`}
      >
        {avatar ?? (
          <AgentLogo
            proxy={(session.proxy_plugin_id ?? session.executor) as ProductExecutor | null}
            fallback={session.agent_name || session.executor}
            size={20}
          />
        )}
      </span>
      <div className="ri-body">
        <div className="ri-row1">
          <span className="ri-title">{session.name || `session ${session.id.slice(0, 6)}`}</span>
          {/* Row markers follow the title (owner 2026-12-03): the avatar
              column stays clean and every title starts on the same x.
              Remote: globe-code while its environment is connected, globe-x
              once the Host reports the disconnect. */}
          {session.remote_execution && (
            <span
              className={`ri-remote-badge${remoteDisconnected ? ' disconnected' : ''}`}
              title={t(remoteDisconnected ? 'coding.session.remoteDisconnected' : 'coding.session.remoteSession')}
              aria-label={t(remoteDisconnected ? 'coding.session.remoteDisconnected' : 'coding.session.remoteSession')}
              data-testid={`session-remote-${session.id}`}
            >
              {remoteDisconnected
                ? <GlobeX size={ICON_SIZE_SMALL} aria-hidden />
                : <GlobeCode size={ICON_SIZE_SMALL} aria-hidden />}
            </span>
          )}
          {/* Delegation glyph: this session CREATED a child conversation via
              the Gian MCP session.create tool. The badge marks the caller —
              created_by_session_id sits on the child, so SessionsSidebar
              derives the caller set and passes it down as a per-row flag. */}
          {delegatedCaller && (
            <span
              className="ri-delegate-badge"
              title={t('coding.session.delegatedCaller')}
              aria-label={t('coding.session.delegatedCaller')}
              data-testid={`session-delegated-${session.id}`}
            >
              <Compass size={ICON_SIZE_SMALL} aria-hidden />
            </span>
          )}
          {/* Pinned (IM inbox): no Pinned section any more, so the row says it. */}
          {pinned && (
            <span
              className="ri-pin-badge"
              title={t('coding.sidebar.section.pinned')}
              aria-label={t('coding.sidebar.section.pinned')}
              data-testid={`session-pinned-${session.id}`}
            >
              <Pin size={ICON_SIZE_SMALL} aria-hidden />
            </span>
          )}
          {/* Timer glyph (2026-09-15 owner): the chat owns a live Schedule. */}
          {hasSchedule && (
            <span
              className="ri-schedule-badge"
              title={t('coding.session.scheduledTasks')}
              aria-label={t('coding.session.scheduledTasks')}
              data-testid={`session-schedule-${session.id}`}
            >
              <Timer size={ICON_SIZE_SMALL} aria-hidden />
            </span>
          )}
        </div>
        {sub && <div className="ri-sub" data-testid={`session-sub-${session.id}${testIdSuffix}`}>{sub}</div>}
      </div>
      {/* Row end (mockup): the status word over the age, or Allow / Deny
          when a Needs-you request can be decided right here. */}
      {laterRow && !deleting ? (
        <div className="ri-meta ri-later">
          {dispatch && (
            <button
              type="button"
              className="ri-later-done"
              data-testid={`session-later-done-${session.id}`}
              title={t('messages.later.done')}
              aria-label={t('messages.later.done')}
              onClick={event => {
                event.stopPropagation();
                dispatch('session.setLater', { sessionId: session.id, later: false });
              }}
              onKeyDown={event => event.stopPropagation()}
            >
              <Check size={12} aria-hidden />
            </button>
          )}
          <span className={`ri-age ${session.executor}`} title={t('coding.session.lastActivity')}>{relTime(session.updated_at)}</span>
        </div>
      ) : (
      <div className="ri-meta">
        {deleting
          ? <span className="spinner" role="status" aria-label={t('coding.session.deleting')} />
          : decidable
            ? (
              <span className="ri-mini" onClick={event => event.stopPropagation()}>
                <button type="button" className="go" data-testid={`session-allow-${session.id}`}
                        onClick={() => decide('allow_once', allowOption)}>
                  {t('chats.needsYou.allow')}
                </button>
                <button type="button" data-testid={`session-deny-${session.id}`}
                        onClick={() => decide('decline', denyOption)}>
                  {t('chats.needsYou.deny')}
                </button>
              </span>
            )
            : shownState && (
              <span className={`ri-state ${shownState.tone}`} data-testid={`session-state-${session.id}${testIdSuffix}`}>
                {shownState.label}
              </span>
            )}
        {!deleting && !decidable && (
          <span className={`ri-age ${session.executor}`} title={t('coding.session.lastActivity')}>{relTime(session.updated_at)}</span>
        )}
      </div>
      )}
    </div>
  );
}
