import { useMemo } from 'react';
import type { Session } from '@gian/shared';
import { ChatContextPanel } from '../components/ChatContextPanel.js';
import { BotActivityTab } from '../bots/BotActivity.js';
import { ChatPanelOpenContext, type ChatPanelRequest } from '../presentation/chat-panel.js';
import type { PlanLifecycleState } from '../transcript/apply.js';
import type { TranscriptItem } from '../types.js';

/**
 * Something that belongs to a conversation, as a tab beside it: its pinned
 * Summary (a bot's Activity), a plan or an Agent's detail (0.7.0 IDE shell — these used to
 * open in Panel 3). Side chats are tabs of their own (SideChatTab).
 */
export function PanelTab({
  session,
  request,
  items,
  plan,
  onShowLastTurn,
  onOpenChat,
  onClose,
}: {
  session: Session;
  request: ChatPanelRequest;
  items: TranscriptItem[];
  plan: PlanLifecycleState | undefined;
  onShowLastTurn: (turn: number, path: string) => void;
  /** Detail opened from inside the panel (an event feed row). */
  onOpenChat: (request: ChatPanelRequest) => void;
  onClose: () => void;
}) {
  const target = useMemo(() => ({ ...request, sessionId: session.id }), [request, session.id]);
  return (
    <ChatPanelOpenContext.Provider value={onOpenChat}>
      <div className="panel-tab" data-testid={`panel-tab-${request.kind}`}>
        {request.kind === 'activity' ? <BotActivityTab sessionId={session.id} onUnpin={onClose} /> : (
        <ChatContextPanel
          target={target}
          items={items}
          planText={plan?.text}
          planCompleted={plan?.completed}
          planStatus={plan?.status}
          planTurn={plan?.turn}
          summary={request.kind === 'summary' ? { session, onShowLastTurn } : null}
          onClose={onClose}
          closeOnEscape={false}
        />
        )}
      </div>
    </ChatPanelOpenContext.Provider>
  );
}
