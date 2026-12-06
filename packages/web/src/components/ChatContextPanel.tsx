import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { X } from 'lucide-react';

import { useT } from '../i18n/index.js';
import type { ChatPanelTarget } from '../presentation/chat-panel.js';
import { ChatStatus } from './ChatStatus.js';
import {
  projectSessionContext,
  type AgentRunDisplayItem,
} from '../presentation/session-context.js';
import { MarkdownText } from '../transcript/items.js';
import { eventFeedItems } from '../transcript/event-feed.js';
import { EventFeed } from '../transcript/EventFeed.js';
import { transcriptItemIdentity } from '../transcript/identity.js';
import type { TranscriptItem } from '../types.js';

interface Props {
  target: ChatPanelTarget;
  items: TranscriptItem[];
  planText?: string;
  planCompleted?: boolean;
  planStatus?: 'active' | 'paused' | 'completed';
  planTurn?: number;
  /** The Summary pin needs the chat itself and its Changes opener. */
  summary?: {
    session: import('@gian/shared').Session;
    onShowLastTurn: (turn: number, path: string) => void;
  } | null;
  onClose: () => void;
  /** Escape closes the panel (default). A workbench tab closes like any
   *  other tab instead. */
  closeOnEscape?: boolean;
}

export function ChatContextPanel({
  target,
  items,
  planText,
  planCompleted,
  planStatus,
  planTurn,
  summary,
  onClose,
  closeOnEscape = true,
}: Props) {
  const t = useT();
  const context = useMemo(
    () => projectSessionContext({
      items,
      planText,
      planCompleted,
      planStatus,
      planTurn,
      sessionId: target.sessionId,
      includeAgentHistory: true,
      includePlanHistory: true,
    }),
    [items, planText, planCompleted, planStatus, planTurn, target.sessionId],
  );

  useEffect(() => {
    if (!closeOnEscape) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') onClose();
    }
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [closeOnEscape, onClose]);

  if (target.kind === 'summary') {
    return (
      <aside className="chat-context-panel summary" aria-label={t('chatStatus.summary')}>
        <header className="chat-context-head">
          <div>
            <span className="chat-context-owner">{t('chatPanel.owner')}</span>
            <h2>{t('chatStatus.summary')}</h2>
          </div>
          <button
            type="button"
            className="chat-context-close"
            aria-label={t('common.close')}
            title={t('common.close')}
            onClick={onClose}
          >
            <X aria-hidden />
          </button>
        </header>
        <div className="chat-context-scroll">
          {summary ? (
            <ChatStatus
              variant="panel"
              session={summary.session}
              items={items}
              planText={planText}
              planCompleted={planCompleted}
              planStatus={planStatus}
              planTurn={planTurn}
              onShowLastTurn={summary.onShowLastTurn}
            />
          ) : (
            <div className="chat-context-empty">{t('chatPanel.unavailable')}</div>
          )}
        </div>
      </aside>
    );
  }

  const agent = target.kind === 'agent'
    ? context.agents.find(item => item.id === target.id) ?? null
    : null;
  const plan = target.kind === 'plan' ? context.plan : null;
  const detail = target.kind === 'transcript-detail' ? target : null;
  // Event feed (event box → panel 2): the SAME live projection the box
  // renders, recomputed from `items` on every update so the panel tracks
  // the turn in real time. Every row drills into its detail (structured
  // payload or raw-item JSON) via the surrounding ChatPanelOpenContext.
  const feedTurn = target.kind === 'event-feed' ? target.turn : null;
  const feedAnchor = target.kind === 'event-feed' ? target.anchorId : undefined;
  const feed = useMemo(
    () => (feedTurn === null ? null : eventFeedItems(items, feedTurn)),
    [items, feedTurn],
  );
  const feedScrollRef = useRef<HTMLDivElement>(null);
  const feedTail = feed && feed.length > 0 ? transcriptItemIdentity(feed[feed.length - 1]!) : '';
  // Live tail, same pinning rule as the box: newest event stays visible. An
  // anchor jump positions the feed itself — pinning would fight it.
  useLayoutEffect(() => {
    const el = feedScrollRef.current;
    if (feed && el && !feedAnchor) el.scrollTop = el.scrollHeight;
  }, [feed, feed?.length, feedTail, feedAnchor]);
  const title = target.kind === 'plan'
    ? t('chatPanel.plan.title')
    : target.kind === 'agent'
      ? t('chatPanel.agent.title')
      : target.kind === 'event-feed'
        ? t('chatPanel.eventFeed.title')
        : target.kind === 'sidechat'
          ? t('sidechat.title')
          : target.kind === 'activity'
            ? t('activity.title')
            : target.title;

  return (
    <aside className="chat-context-panel" aria-label={title}>
      <header className="chat-context-head">
        <div>
          <span className="chat-context-owner">{t('chatPanel.owner')}</span>
          <h2>{title}</h2>
        </div>
        <button
          type="button"
          className="chat-context-close"
          aria-label={t('common.close')}
          title={t('common.close')}
          onClick={onClose}
        >
          <X aria-hidden />
        </button>
      </header>

      <div className="chat-context-scroll" ref={feed ? feedScrollRef : undefined}>
        {plan && (
          <section className="chat-context-plan approval-plan-md">
            {plan.totalSteps > 0 && (
              <div className="chat-context-progress">
                <span>{t('chatPanel.plan.progress')}</span>
                <strong>{plan.completedSteps}/{plan.totalSteps}</strong>
              </div>
            )}
            <MarkdownText>{plan.markdown}</MarkdownText>
          </section>
        )}

        {agent && <AgentDetail agent={agent} />}

        {detail && <pre className="chat-context-detail">{detail.text}</pre>}

        {feed && feed.length > 0 && (
          <EventFeed
            items={feed}
            anchorId={feedAnchor}
            anchorRequest={target.kind === 'event-feed' ? target : undefined}
          />
        )}

        {feed && feed.length === 0 && (
          <div className="chat-context-empty">{t('chatPanel.eventFeed.empty')}</div>
        )}

        {!plan && !agent && !detail && !feed && (
          <div className="chat-context-empty">{t('chatPanel.unavailable')}</div>
        )}
      </div>
    </aside>
  );
}

function AgentDetail({ agent }: { agent: AgentRunDisplayItem }) {
  const t = useT();
  const [, setTick] = useState(0);
  useEffect(() => {
    if (agent.status !== 'running') return;
    const timer = window.setInterval(() => setTick(value => value + 1), 1_000);
    return () => window.clearInterval(timer);
  }, [agent.status]);

  const providerName =
    agent.provider === 'claude' ? 'Claude'
    : agent.provider === 'codex' ? 'Codex'
    : 'Kimi';
  const statusLabel =
    agent.status === 'running' ? t('coding.status.running')
    : agent.status === 'interrupted' ? t('coding.status.interrupted')
    : agent.status === 'error' ? t('coding.status.error')
    : t('coding.status.done');
  const prompt = agentPrompt(agent.input);
  const elapsedTo = agent.completedAt
    ?? (agent.status === 'running' ? Date.now() : agent.updatedAt);

  return (
    <article className="chat-agent-detail">
      <div className="chat-agent-summary">
        <div>
          <div className="chat-agent-kicker">
            <span className="chat-agent-provider" data-provider={agent.provider}>
              <span aria-hidden />
              {providerName}
            </span>
            <span className={`chat-agent-state chat-agent-state--${agent.status}`}>
              {statusLabel}
            </span>
          </div>
          <h3>{agent.description}</h3>
        </div>
      </div>

      <dl className="chat-agent-meta">
        {agent.agentType && (
          <Meta label={t('chatPanel.agent.role')} value={agent.agentType} />
        )}
        {agent.model && (
          <Meta label={t('chatPanel.agent.model')} value={agent.model} />
        )}
        {agent.background !== undefined && (
          <Meta
            label={t('chatPanel.agent.execution')}
            value={t(agent.background
              ? 'chatPanel.agent.background'
              : 'chatPanel.agent.foreground')}
          />
        )}
        <Meta
          label={t('chatPanel.agent.duration')}
          value={formatDuration(Math.max(0, elapsedTo - agent.startedAt))}
        />
        {agent.agentId && (
          <Meta label={t('chatPanel.agent.agentId')} value={agent.agentId} mono />
        )}
        {agent.taskId && (
          <Meta label={t('chatPanel.agent.taskId')} value={agent.taskId} mono />
        )}
      </dl>

      {prompt && (
        <section className="chat-agent-section">
          <h4>{t('chatPanel.agent.prompt')}</h4>
          <div className="chat-agent-markdown">
            <MarkdownText>{prompt}</MarkdownText>
          </div>
        </section>
      )}

      <section className="chat-agent-section">
        <h4>
          {agent.status === 'error' || agent.status === 'interrupted'
            ? t('chatPanel.agent.error')
            : t('chatPanel.agent.result')}
        </h4>
        {agent.output && agent.status !== 'running' ? (
          <div className="chat-agent-markdown">
            <MarkdownText>{agent.output}</MarkdownText>
          </div>
        ) : (
          <p className="chat-agent-waiting">
            {agent.status === 'running'
              ? t('chatPanel.agent.waiting')
              : t('chatPanel.agent.noResult')}
          </p>
        )}
      </section>
    </article>
  );
}

function agentPrompt(input: Record<string, unknown> | undefined): string {
  if (!input) return '';
  for (const key of ['prompt', 'description', 'task', 'message']) {
    const value = input[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

function Meta({
  label,
  value,
  mono = false,
}: {
  label: string;
  value: string;
  mono?: boolean;
}) {
  return (
    <div>
      <dt>{label}</dt>
      <dd className={mono ? 'mono' : undefined} title={value}>{value}</dd>
    </div>
  );
}

function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1_000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  if (minutes < 60) return rest > 0 ? `${minutes}m ${rest}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m`;
}
