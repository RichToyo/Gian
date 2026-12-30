/**
 * A chat in the Bots & Sessions sidebar, under its repo and in the flat lists
 * (PRD §5.2): the Agent's logo and the title; at the end its marks (started
 * another chat, pinned, has a schedule), its state and its age. "Agent · place
 * · branch" is in the tooltip. In the Needs-you list a second line has what it
 * asks, with **Allow / Deny** when that can be decided here.
 */
import type { ReactNode } from 'react';
import { Compass, Pin, Timer } from 'lucide-react';
import type { ProductExecutor, Session } from '@gian/shared';
import { AgentLogo } from '../components/AgentLogo.js';
import { useChatRowMenu } from '../components/chat-row-menu.js';
import { agentLook } from '../transcript/authors.js';
import { useSessionOnScreen } from '../workbench/on-screen.js';
import { OPENS } from '../workbench/open-gesture.js';
import { useApprovalChoice } from '../controllers/approval-choice.js';
import { useScheduledSessionIds } from '../controllers/use-schedules.js';
import { useT } from '../i18n/index.js';
import { useSessionOperationPending } from '../operations/use-operations.js';
import { isQuietSession } from '@gian/shared';
import { Button, named, SideRow, Status, type StatusState } from '../ui/index.js';
import { RowSign, RowTime } from './status.js';

export interface RowState { state: StatusState; /** Another word than the state's own. */ label?: string }

/** The chat's own state, the same four as its tab's dot (owner 2026-12-05):
 *  Running, Needs you (pending), Failed, and Done while unread. Nothing
 *  else, never "Idle". Reading changes only Done; see `canMarkUnread`. */
export function sessionRowState(session: Session, shown: boolean): RowState | null {
  // A conversation the owner didn't start (a bot's Worker): waiting on its
  // bot or parent reads as running, and it is never unread.
  const quiet = isQuietSession(session);
  if (session.status === 'running' || (quiet && session.status === 'pending')) return { state: 'running' };
  if (session.status === 'pending') return { state: 'needs' };
  if (session.status === 'error') return { state: 'failed' };
  if (session.status === 'done' && session.unread === 1 && !shown && !quiet) return { state: 'done' };
  return null;
}

/** "Codex · gian-web · fix/login" (owner 2026-12-05): the Agent, where the
 *  chat lives (its bot or repo), and the branch. */
export function sessionRowSubtitle(session: Session, place?: string | null): string {
  return [
    agentLook(session).name,
    place,
    session.branch,
  ].filter(Boolean).join(' · ');
}

export function SessionRow({ session, active, delegatedCaller, onSelect, onPin, onArchive, place, needsYou = false }: {
  /** Where the chat lives (its repo), in a list that does not say it. */
  place?: string | null;
  /** The Needs-you list: the request's command on a second line, and
   *  Allow / Deny right on the row when the request can be decided here. */
  needsYou?: boolean;
  session: Session;
  active: boolean;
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
  // The session owns at least one live (active/paused) Schedule.
  const hasSchedule = useScheduledSessionIds().has(session.id);
  // Destructive-delete rule (proposal §5): the row stays visible with a
  // pending affordance until the canonical session:deleted removes it.
  const deleting = useSessionOperationPending(session.id, 'session.delete');
  const { request, decide } = useApprovalChoice(needsYou ? session.id : '');
  // Read where it shows, which the row of the one open now may not be: its
  // side pane covers it on a narrow page.
  const shown = useSessionOnScreen(session.id);
  const state = sessionRowState(session, shown);
  const { name: agentName } = agentLook(session);
  const asking = needsYou && request
    ? request.category === 'question'
      ? t('chats.needsYou.asks')
      : (request.command || request.title || '').split('\n')[0]!.trim()
    : '';
  const mark = (id: string, label: string, icon: ReactNode) => <span className="side-mark" {...named(label)} data-testid={`session-${id}-${session.id}`}>{icon}</span>;
  return (
    <SideRow
      icon={<AgentLogo proxy={(session.proxy_plugin_id ?? session.executor) as ProductExecutor | null} fallback={agentName} size={16} />}
      name={session.name || t('coding.session.untitled')}
      more={[state && state.state !== 'needs' && t(`status.${state.state}`), sessionRowSubtitle(session, place)].filter(Boolean).join(' · ')}
      current={active}
      unread={session.unread === 1 && !shown && !isQuietSession(session)}
      end={deleting ? <Status state="busy" as="dot" role="status">{t('coding.session.deleting')}</Status> : (
        <>
          {delegatedCaller && mark('delegated', t('coding.session.delegatedCaller'), <Compass aria-hidden />)}
          {pinned && mark('pinned', t('coding.sidebar.section.pinned'), <Pin aria-hidden />)}
          {hasSchedule && mark('schedule', t('coding.session.scheduledTasks'), <Timer aria-hidden />)}
          {state && <RowSign state={state.state} testId={`session-state-${session.id}`} />}
          <RowTime at={session.updated_at} />
        </>
      )}
      aria-busy={deleting || undefined}
      data-testid={`session-row-${session.id}`}
      {...OPENS}
      onClick={onSelect}
      {...menu}
    >
      {asking && (
        <span className="side-sub">
          <span className="side-ask" data-testid={`session-sub-${session.id}`}>{agentName} · {request?.category === 'question' ? asking : <code>{asking}</code>}</span>
          {decide && !deleting && (
            <span className="side-decide" onClick={event => event.stopPropagation()}>
              <Button size="sm" variant="primary" data-testid={`session-allow-${session.id}`} disabled={decide.busy} onClick={decide.allow}>{t('chats.needsYou.allow')}</Button>
              <Button size="sm" data-testid={`session-deny-${session.id}`} disabled={decide.busy} onClick={decide.deny}>{t('chats.needsYou.deny')}</Button>
            </span>
          )}
        </span>
      )}
    </SideRow>
  );
}
