import { useMemo } from 'react';
import type { SignedOutWays } from '../agents/signed-out.js';
import type { SessionCommands } from '../controllers/use-session-commands.js';
import {
  ChatPanelOpenContext,
} from '../presentation/chat-panel.js';
import type { ChatPanelRequest } from '../presentation/chat-panel.js';
import {
  DiffOpenContext,
  FileRefRehypeContext,
  LinkBehaviorContext,
  PlanOpenContext,
} from '../transcript/items.js';
import type { PlanOpenPayload } from '../transcript/items.js';
import type { LinkBehavior } from '../transcript/items.js';
import { fileLinkHref } from '../links/link-behavior.js';
import type { DiffItem } from '../types.js';
import { SessionMain, type SessionViewProps } from './SessionMain.js';

interface SessionSurfaceProps extends SessionViewProps {
  commands: SessionCommands;
  onOpenFile: (absolutePath: string, line?: number) => void;
  onOpenWebUrl?: LinkBehavior['openWebUrl'];
  /** Click-time fallback for relative markdown links the render-time linkify
   *  pass didn't resolve (routed through LinkBehavior.openRelative). */
  onOpenRelativeFile: (href: string) => void;
  onOpenDiff: (item: DiffItem) => void;
  onOpenPlan: (payload: PlanOpenPayload) => void;
  signedOutWays?: SignedOutWays;
  onOpenChat: (request: ChatPanelRequest) => void;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  fileRehype: null | (() => (tree: any) => void);
  containerClassName?: string;
}

export function SessionSurface({
  commands,
  onOpenFile,
  onOpenWebUrl,
  onOpenRelativeFile,
  onOpenDiff,
  onOpenPlan,
  signedOutWays,
  onOpenChat,
  fileRehype,
  containerClassName,
  ...view
}: SessionSurfaceProps) {
  const { session } = view;
  const linkBehavior = useMemo<LinkBehavior>(() => ({
    openWebUrl: onOpenWebUrl ?? null,
    openFile: onOpenFile,
    fileHref: fileLinkHref,
    openRelative: onOpenRelativeFile,
  }), [onOpenWebUrl, onOpenFile, onOpenRelativeFile]);
  const content = (
    <LinkBehaviorContext.Provider value={linkBehavior}>
      <FileRefRehypeContext.Provider value={fileRehype}>
        <DiffOpenContext.Provider value={onOpenDiff}>
          <PlanOpenContext.Provider value={onOpenPlan}>
            <ChatPanelOpenContext.Provider value={onOpenChat}>
              <SessionMain
                key={session.id}
                {...view}
                onSend={(text, options) => commands.onSend(session.id, text, options)}
                onSendSkill={(name, path) => commands.onSendSkill(session.id, name, path)}
                onStop={() => commands.onStop(session.id)}
                onApprove={(approvalId, decision, answers, context) =>
                  commands.onApprove(session.id, approvalId, decision, answers, context)}
                onQueueAdd={(text, attachments, contextItems, composerDocument) =>
                  commands.onQueueAdd(session.id, text, attachments, contextItems, composerDocument)}
                onQueueRemove={queueId => commands.onQueueRemove(session.id, queueId)}
                onQueueUpdate={(queueId, text) => commands.onQueueUpdate(session.id, queueId, text)}
                onQueueClear={() => commands.onQueueClear(session.id)}
                onQueueSendNow={() => commands.onQueueSendNow(session.id)}
                onSteer={(text, options, draft) =>
                  commands.onSteer(
                    session.id,
                    text,
                    options?.attachments,
                    options?.contextItems,
                    options?.composerDocument,
                    draft,
                  )}
                signedOutWays={signedOutWays}
                onSetMode={mode => commands.onSetMode(session.id, mode)}
                onSetModel={model => commands.onSetModel(session.id, model)}
                onSetEffort={effort => commands.onSetEffort(session.id, effort)}
                onSetServiceTier={tier => commands.onSetServiceTier(session.id, tier)}
                onSetNativeConfig={(configId, value) =>
                  commands.onSetNativeConfig(session.id, configId, value)}
                onSetTurnConfig={(optionId, value) =>
                  commands.onSetTurnConfig(session.id, optionId, value, {
                    ...(session.turn_config ?? {}),
                    [optionId]: value,
                  })}
              />
            </ChatPanelOpenContext.Provider>
          </PlanOpenContext.Provider>
        </DiffOpenContext.Provider>
      </FileRefRehypeContext.Provider>
    </LinkBehaviorContext.Provider>
  );

  return containerClassName ? <div className={containerClassName}>{content}</div> : content;
}
