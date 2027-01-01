/** "Reference conversation" of a composer's "+": every session the Host lists,
 *  the newest first, in the shared menu with its field to look for one. */
import { useEffect, useState } from 'react';
import { MessageSquare } from 'lucide-react';
import { isHidden, type Session, type Workspace } from '@gian/shared';
import { loadSessions, loadWorkspaces } from '../../api.js';
import { useT } from '../../i18n/index.js';
import { Menu, type MenuEntry } from '../../ui/index.js';
import { relTime } from '../../views/session-list-status.js';

export interface SessionReferenceChoice {
  sessionId: string;
  title: string;
  workspaceName?: string;
}

/** Same display-name rule as the Sessions rail. */
export function sessionReferenceTitle(session: Pick<Session, 'id' | 'name'>): string {
  return session.name?.trim() || `session ${session.id.slice(0, 6)}`;
}

export function SessionReferencePicker({ anchor, excludeSessionId, onSelect, onClose }: {
  anchor: Element;
  /** The session owning the composer cannot reference itself. */
  excludeSessionId?: string;
  onSelect: (choice: SessionReferenceChoice) => void;
  onClose: () => void;
}) {
  const t = useT();
  const [known, setKnown] = useState<{ sessions: Session[]; workspaces: Workspace[] } | null>(null);
  useEffect(() => {
    let alive = true;
    void Promise.all([loadSessions(), loadWorkspaces()])
      .then(([sessions, workspaces]) => { if (alive) setKnown({ sessions, workspaces }); })
      .catch(() => { if (alive) setKnown({ sessions: [], workspaces: [] }); });
    return () => { alive = false; };
  }, []);

  const sessions = (known?.sessions ?? []).filter(session => session.id !== excludeSessionId && !isHidden(session)).sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  const entries: MenuEntry[] = [
    { kind: 'header', id: 'title', label: t('composer.sessionPicker.title') },
    ...(sessions.length === 0 ? [{ kind: 'note' as const, id: 'none', label: t(known ? 'composer.sessionPicker.empty' : 'composer.sessionPicker.loading') }] : []),
    ...sessions.map((session): MenuEntry => {
      const title = sessionReferenceTitle(session);
      const workspaceName = known?.workspaces.find(workspace => workspace.id === session.workspace_id)?.name;
      return {
        id: session.id, icon: MessageSquare, label: title, hint: [workspaceName, relTime(session.updated_at)].filter(Boolean).join(' · '),
        ...(workspaceName && { words: workspaceName }), testId: `session-reference-row-${session.id}`,
        onSelect: () => onSelect({ sessionId: session.id, title, ...(workspaceName && { workspaceName }) }),
      };
    }),
  ];
  return (
    <Menu anchor={anchor} entries={entries} onClose={onClose} side="above" label={t('composer.sessionPicker.title')} testId="session-reference-picker"
          filter={{ placeholder: t('composer.sessionPicker.search'), empty: t('composer.sessionPicker.empty') }} />
  );
}
