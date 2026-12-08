// The status pill and its panel wired the way SessionMain wires them (pill in
// the header, panel beside the conversation), for the pill/panel suites.
import { useRef, type ReactNode } from 'react';
import type { Session } from '@gian/shared';
import { ChatStatus } from '../src/components/ChatStatus.js';
import { StatusPanel } from '../src/components/StatusPanel.js';
import { useStatusPanel } from '../src/presentation/status-panel.js';
import { useBotActivity, useBotDetail, useBotForSession } from '../src/bots/bots-store.js';
import { useActivityFocus } from '../src/bots/BotActivity.js';
import type { PaJobDetail } from '../src/assistants/pa-client.js';
import { useAssistantJob } from '../src/controllers/use-assistant-job.js';
import type { TranscriptItem } from '../src/types.js';

export function StatusHarness({ session, items, job, onShowLastTurn, children }: {
  session: Session;
  items: TranscriptItem[];
  /** An assistant job; omitted, it is read from the Host (as SessionMain does). */
  job?: PaJobDetail | null;
  onShowLastTurn: (turn: number, path: string) => void;
  /** Conversation content (a task card, a button to click outside). */
  children?: ReactNode;
}) {
  const bot = useBotForSession(session.id);
  const botDetail = useBotDetail(bot?.id ?? null);
  const activity = useBotActivity(bot?.id ?? null);
  const fetchedJob = useAssistantJob(job === undefined && !bot ? session.id : null);
  const assistantJob = bot ? null : job === undefined ? fetchedJob : job;
  const areaRef = useRef<HTMLDivElement>(null);
  const panel = useStatusPanel(areaRef, session.id);
  useActivityFocus(bot?.id ?? null, panel.show);
  return (
    <main className="main">
      <div className="chat-head">
        <ChatStatus
          session={session}
          items={items}
          onShowLastTurn={onShowLastTurn}
          job={assistantJob}
          bot={botDetail}
          activity={activity}
          open={panel.shown}
          onToggle={panel.toggle}
        />
      </div>
      <div className="main-row" ref={areaRef} data-testid="main-row">
        <div className="main-body" data-testid="main-body">
          <button type="button" data-testid="outside">Conversation</button>
          {children}
        </div>
        {panel.shown && panel.mode && (
          <StatusPanel
            session={session}
            items={items}
            job={assistantJob}
            bot={bot}
            botDetail={botDetail}
            activity={activity}
            mode={panel.mode}
            onClose={panel.toggle}
            onDismiss={panel.dismiss}
            onShowLastTurn={onShowLastTurn}
          />
        )}
      </div>
    </main>
  );
}
