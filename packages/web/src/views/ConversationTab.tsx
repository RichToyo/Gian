import { useMemo } from 'react';
import type { Session, Workspace } from '@gian/shared';
import { LinkPreviewContext } from '@gian/chat-ui';
import { useCatalogActions } from '../controllers/use-catalog-actions.js';
import type { SessionCommands } from '../controllers/use-session-commands.js';
import type { TranscriptHistoryState } from '../controllers/use-transcript-hydration.js';
import { sessionActionControlState } from '../components/action-gating.js';
import { createWebLinkBehavior } from '../links/link-behavior.js';
import { createLinkPreviewClient } from '../links/link-preview-client.js';
import { MIRRORED_SESSION_UNAVAILABLE } from '../remote-environments.js';
import { EN } from '../i18n/en.js';
import type { ChatPanelRequest } from '../presentation/chat-panel.js';
import { SessionDirectoryContext, type SessionDirectory } from '../presentation/session-directory.js';
import type { PlanLifecycleState } from '../transcript/apply.js';
import type { PlanOpenPayload } from '../transcript/items.js';
import type { DiffItem, QueueEntry, TranscriptItem } from '../types.js';
import { SessionSurface } from './SessionSurface.js';

export interface MessageFocus {
  messageId?: string;
  interactionId?: string;
  turn?: number;
  nonce: number;
  turnId?: string;
  documentId?: string;
  textRevision?: string;
}

/** What a conversation tab needs from App, bound to the pane it is in. */
export interface ConversationTabProps {
  session: Session;
  workspace: Workspace | null;
  items: TranscriptItem[];
  history: TranscriptHistoryState | undefined;
  pending: boolean;
  queue: QueueEntry[];
  plan: PlanLifecycleState | undefined;
  commands: SessionCommands;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  fileRehype: null | (() => (tree: any) => void);
  /** Files, diffs, plans and chat panels opened from here go to the other
   *  pane; these are already bound to that rule. */
  onOpenFile: (absolutePath: string, permanent: boolean, line?: number) => void;
  onOpenRelativeFile: (href: string) => void;
  onOpenUrl: (url: string) => boolean;
  onOpenDiff: (item: DiffItem) => void;
  onOpenPlan: (payload: PlanOpenPayload) => void;
  onOpenChat: (request: ChatPanelRequest) => void;
  onShowLastTurnChanges: (turn: number, path: string) => void;
  onReopen: () => void;
  onOpenAgents: () => void;
  onLoadOlder: () => void;
  onRetryHistory: () => void;
  onLoadMessageContext: (focus: { turnId?: string; turn?: number; documentId?: string; textRevision?: string }) => Promise<boolean>;
  onReturnToLatest: () => void;
  scheduleFocus: { runId: string } | null;
  onConsumeScheduleFocus: () => void;
  messageFocus: MessageFocus | null;
  onConsumeMessageFocus: () => void;
  /** The app directory with `open` opening in the other pane (Workers from
   *  the Summary, "Open Worker" on a Needs-you card). */
  directory: SessionDirectory;
}

/**
 * One conversation in a pane: an agent chat, a bot's chat, a Worker or a
 * subtask. Both panes render this same component, so a conversation keeps
 * its scroll and draft when focus moves between panes.
 */
export function ConversationTab(props: ConversationTabProps) {
  const { session } = props;
  const catalogActions = useCatalogActions(session.executor, session.agent_id ?? null);
  const mirroredReason = EN[MIRRORED_SESSION_UNAVAILABLE]!;
  const sideChatControl = useMemo(
    () => sessionActionControlState(session, catalogActions, 'sidechat.create', mirroredReason),
    [catalogActions, session, mirroredReason],
  );
  const forkAtTurnControl = useMemo(
    () => sessionActionControlState(session, catalogActions, 'session.fork.atTurn', mirroredReason),
    [catalogActions, session, mirroredReason],
  );
  const { onOpenFile, onOpenRelativeFile, onOpenUrl } = props;
  const linkBehavior = useMemo(
    () => createWebLinkBehavior({
      openFileInSheet: onOpenFile,
      openRelativeFileHref: onOpenRelativeFile,
      openUrlInBrowser: onOpenUrl,
    }),
    [onOpenFile, onOpenRelativeFile, onOpenUrl],
  );
  const preview = useMemo(() => createLinkPreviewClient(), []);
  const hydrated = props.history?.phase === 'page' || props.history?.phase === 'complete';
  return (
    <SessionDirectoryContext.Provider value={props.directory}>
      <LinkPreviewContext.Provider value={preview}>
        <SessionSurface
          session={session}
          workspace={props.workspace}
          items={props.items}
          hydrated={hydrated}
          history={props.history}
          onLoadOlder={props.onLoadOlder}
          onRetryHistory={props.onRetryHistory}
          pending={props.pending}
          queue={props.queue}
          planText={props.plan?.text}
          planCompleted={props.plan?.completed}
          planStatus={props.plan?.status}
          planTurn={props.plan?.turn}
          commands={props.commands}
          onOpenFile={(absolutePath, line) => onOpenFile(absolutePath, false, line)}
          onOpenRelativeFile={onOpenRelativeFile}
          onOpenDiff={props.onOpenDiff}
          onOpenPlan={props.onOpenPlan}
          onOpenChat={props.onOpenChat}
          fileRehype={props.fileRehype}
          onShowLastTurnChanges={props.onShowLastTurnChanges}
          onReopen={props.onReopen}
          onOpenAgents={props.onOpenAgents}
          forkAtTurnControl={forkAtTurnControl}
          sideChatControl={sideChatControl}
          scheduleFocus={props.scheduleFocus}
          onConsumeScheduleFocus={props.onConsumeScheduleFocus}
          messageFocus={props.messageFocus}
          onConsumeMessageFocus={props.onConsumeMessageFocus}
          onLoadMessageContext={props.onLoadMessageContext}
          onReturnToLatest={props.onReturnToLatest}
          linkBehavior={linkBehavior}
        />
      </LinkPreviewContext.Provider>
    </SessionDirectoryContext.Provider>
  );
}
