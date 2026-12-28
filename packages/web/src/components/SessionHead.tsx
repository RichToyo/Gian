import type { ReactNode } from 'react';
import { ArrowUpRight, EllipsisVertical } from 'lucide-react';
import type { Session } from '@gian/shared';
import { useT } from '../i18n/index.js';
import { useChatChrome, useConversationMenu } from '../presentation/chat-chrome.js';
import { agentLook } from '../transcript/authors.js';
import { ContentHead, IconButton, NameField } from '../ui/index.js';
import { AgentLogo } from './AgentLogo.js';

export type HeadOf = Pick<Session, 'id' | 'name' | 'executor' | 'agent_name' | 'proxy_plugin_id'>;

/** The header of a session's page (v0.8.5): the sign of its agent, its name
 *  with the conversation's menu, and the name as a field while it is changed. */
export function SessionHead({ session, inert, children }: { session: HeadOf; inert: boolean; children?: ReactNode }) {
  const t = useT();
  const chrome = useChatChrome(session.id);
  const menu = useConversationMenu();
  const { name, proxy } = agentLook(session);
  const naming = chrome?.segments.some(segment => segment.kind === 'session' && segment.editing) ?? false;
  return (
    <ContentHead title={session.name || t('coding.session.untitled')} mark={<AgentLogo proxy={proxy} fallback={name} size={20} />} inert={inert} testId="chat-head" titleTestId="chat-head-title"
      menu={menu && { button: { 'aria-haspopup': 'menu', onClick: event => menu.open(session.id, event.currentTarget) } }}
      naming={naming && chrome ? <NameField on="head" initial={session.name ?? ''} label={t('path.menu.rename')} testId="chat-head-rename" onSubmit={chrome.onRenameSubmit} onCancel={chrome.onRenameCancel} /> : undefined}>
      {children}
    </ContentHead>
  );
}

/** In the head of a pane that shows a Worker: what its own page has in its
 *  header, and the way to that page. */
export function WorkerPaneActions({ sessionId, onOpenTab }: { sessionId: string; onOpenTab: () => void }) {
  const t = useT();
  const menu = useConversationMenu();
  return (
    <>
      {menu && <IconButton icon={<EllipsisVertical />} label={t('im.head.more')} aria-haspopup="menu" data-testid="worker-menu"
                           onClick={event => menu.open(sessionId, event.currentTarget, true)} />}
      <IconButton icon={<ArrowUpRight />} label={t('im.workers.openTab')} data-testid="worker-open-tab" onClick={onOpenTab} />
    </>
  );
}
