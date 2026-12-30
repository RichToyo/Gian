import type { Session } from '@gian/shared';
import { formatDayTime, terminalState, withTurnEnds } from '@gian/chat-ui';
import { useT } from '../i18n/index.js';
import type { PaJobDetail } from '../assistants/pa-client.js';
import type { TranscriptItem } from '../types.js';
import { agentLook } from '../transcript/authors.js';
import { AgentLogo } from './AgentLogo.js';
import { AssistantAvatar } from './AssistantAvatar.js';
import { chatStateWord, elapsed, saysSomething, StatusSections, useStatusModel, type StatusSource } from './ChatStatus.js';
import { formatTokenCount } from './composer/context-usage-indicator.js';
import { workStatus, type WorkWord } from '../presentation/work-status.js';
import { EmptyLine, Meter, PageBody, Row, Section, Status, tip } from '../ui/index.js';

/** The last finished turn: how long it took and how it ended. */
export interface LastTurn {
  turn: number;
  durationMs: number;
  endedAt: number;
  outcome: 'worked' | 'failed' | 'stopped';
}

/** Reads the last finished turn from the transcript: from its turn-start
 *  marker (else its first item) to its turn-end marker. */
export function lastTurn(all: TranscriptItem[], live = false): LastTurn | null {
  const items = withTurnEnds(all, live);
  let end: TranscriptItem | null = null;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    if (items[index]!.kind === 'turn-end') { end = items[index]!; break; }
  }
  if (!end || end.kind !== 'turn-end') return null;
  const turn = end.turn;
  const marker = items.find(item => item.kind === 'turn-start' && item.turn === turn);
  const first = marker ?? items.find(item => item.turn === turn);
  const startedAt = first && first.ts <= end.ts ? first.ts : end.ts;
  return { turn, durationMs: end.ts - startedAt, endedAt: end.ts, outcome: terminalState(items, turn, end) };
}

/** "45s", "2m 10s", "1h 5m". */
export function durationWords(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return seconds % 60 ? `${minutes}m ${seconds % 60}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return minutes % 60 ? `${hours}h ${minutes % 60}m` : `${hours}h`;
}

function capital(value: string | null | undefined): string | null {
  return value ? value.charAt(0).toUpperCase() + value.slice(1) : null;
}

/**
 * What a conversation is doing (v0.8.5): who works there, how full its context
 * is and how the last turn went, then its Workers, plan, subagents and changed
 * files. In the tab Status of a session's right pane, and pinned as a tab
 * beside the conversation ("Summary").
 */
export function SessionStatusBody({ pinned = false, onShowLastTurn, ...source }: StatusSource & {
  pinned?: boolean;
  onShowLastTurn: (turn: number, path: string) => void;
}) {
  const t = useT();
  const model = useStatusModel(source);
  return (
    <PageBody side testId={pinned ? 'chat-status-panel' : 'session-status-body'}>
      <StatusOverview session={source.session} items={source.items} job={model.job} now={model.now} />
      <StatusSections model={model} onShowLastTurn={onShowLastTurn} />
      {pinned && !saysSomething(model) && <EmptyLine>{t('chatStatus.nothing')}</EmptyLine>}
    </PageBody>
  );
}

/** Rows without anything to say are left out. */
function StatusOverview({ session, items, job, now }: { session: Session; items: TranscriptItem[]; job: PaJobDetail | null; now: number }) {
  const t = useT();
  const { name: agentName } = agentLook(session);
  const word = chatStateWord(session, items, now, t);
  const state: WorkWord | null = word && (word.key === 'running' ? 'running' : word.key === 'needs' ? 'needs-you' : 'failed');

  const used = session.context_tokens_used ?? null;
  const capacity = session.context_window_tokens ?? null;
  const last = lastTurn(items, session.status === 'running');
  const total = session.conversation_usage_complete === 1 && typeof session.conversation_total_tokens === 'number'
    ? session.conversation_total_tokens
    : null;
  const tokensDetail = total !== null && typeof session.conversation_input_tokens === 'number'
    && typeof session.conversation_output_tokens === 'number'
    ? t('statusPanel.tokens.detail')
      .replace('{input}', formatTokenCount(session.conversation_input_tokens))
      .replace('{output}', formatTokenCount(session.conversation_output_tokens))
    : undefined;
  const facts = [session.model, capital(session.thinking_effort)];

  return (
    <Section data-testid="status-overview">
      {job ? (
        // The chat of an older assistant: what it is there for.
        <Row inline className="is-line" leading={<AssistantAvatar name={job.job.title} seed={job.job.botId} size={20} />} label={<b>{job.job.title}</b>}
             help={[agentName, ...facts].filter(Boolean).join(' · ')}
             control={<Status state={workStatus(job.job.status)} data-testid="status-state">{`${t(`status.${workStatus(job.job.status)}`)}${job.job.status === 'working' ? ` ${elapsed(now - job.job.createdAt)}` : ''}`}</Status>} />
      ) : (
        <Row inline className="is-line" leading={<AgentLogo proxy={session.proxy_plugin_id ?? session.executor} fallback={agentName} size={20} />} label={<b>{agentName}</b>}
             help={facts.filter(Boolean).join(' · ')}
             control={word && state && <Status state={workStatus(state)} data-testid="status-state">{word.text}</Status>} />
      )}
      {used !== null && <ContextRow used={used} capacity={capacity} />}
      {last && (
        <Row inline data-testid="status-last-turn" label={t('statusPanel.lastTurn')}
             help={<span {...(last.outcome === 'failed' && { className: 'cs-del' })}>{t(`statusPanel.lastTurn.${last.outcome}`).replace('{time}', durationWords(last.durationMs))}{' · '}{formatDayTime(last.endedAt)}</span>} />
      )}
      {total !== null && (
        <Row inline data-testid="status-tokens" label={t('statusPanel.tokens')}
             help={<span {...tip(tokensDetail)}>{t('statusPanel.tokens.total').replace('{n}', formatTokenCount(total))}</span>} />
      )}
    </Section>
  );
}

/** How full the agent's context is, as it says: of how much, when that is known. */
function ContextRow({ used, capacity }: { used: number; capacity: number | null }) {
  const t = useT();
  const share = capacity ? Math.min(1, Math.max(0, used / capacity)) : null;
  return (
    <Row
      inline
      data-testid="status-context"
      label={t('statusPanel.context')}
      help={share !== null && capacity
        ? t('statusPanel.context.of').replace('{percent}', String(Math.round(share * 100))).replace('{used}', formatTokenCount(used)).replace('{window}', formatTokenCount(capacity))
        : t('statusPanel.context.used').replace('{used}', formatTokenCount(used))}
      control={share !== null && <span className="cs-meter"><Meter share={share} /></span>}
    />
  );
}
