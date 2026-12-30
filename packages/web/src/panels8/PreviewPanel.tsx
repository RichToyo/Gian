import { type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import { useT } from '../i18n/index.js';
import { PreviewEmptyState } from '../components/shell/PreviewEmptyState.js';
import { PanelTabs, closeEntries, type TabFace } from '../components/shell/TabRow.js';
import { TabInFrontContext, useDirtyTabs } from '../workbench/dirty-tabs.js';
import { activatePreview, closePreview, getPreview, movePreview, pinPreview, previewPageId, updatePreview, usePreview, type PreviewTab } from './preview-model.js';
import '../styles/panels-v08.css';
import type { MenuEntry } from '../ui/index.js';
import { ofInputMethod } from '../ui/LiveInput.js';

/**
 * Panel 2 › Preview (mock 8): its own row of tabs, then the page of the one in
 * front, rendered by the App with the same views Panel 1 uses. A tab in italics
 * isn't kept yet: the next one takes its place, a double click keeps it. With no
 * tabs, the one-line empty state. A page with unsaved text stays mounted behind
 * the others, as in the window's tabs.
 */
export function PreviewPanel({ hidden = false, face, render, menu, onClose, onEmptied, onFocus }: {
  /** The panel shows something else (or nothing); only unsaved pages stay. */
  hidden?: boolean;
  /** What a tab shows (the App knows the names of files, documents and side chats). */
  face: (tab: PreviewTab) => TabFace;
  render: (tab: PreviewTab) => ReactNode;
  /** What a tab's menu has beside Keep open and Close. */
  menu?: (tab: PreviewTab) => MenuEntry[];
  /** Closing may need a question (a side chat, unsaved text): what may go. */
  onClose?: (tabs: PreviewTab[]) => Promise<PreviewTab[]> | PreviewTab[];
  /** The last tab closed (M9.3): the App collapses Panel 2 when Browser
   *  and Terminal are empty too (R4-D2). */
  onEmptied?: () => void;
  /** Fired when the user interacts with or focuses the Preview pane. */
  onFocus?: () => void;
}) {
  const t = useT();
  const preview = usePreview();
  const dirty = useDirtyTabs();
  const unsaved = (tab: PreviewTab) => dirty.has(previewPageId(tab));
  if (preview.tabs.length === 0) return <PreviewEmptyState />;
  const active = preview.tabs.find(tab => tab.id === preview.activeId) ?? preview.tabs.at(-1)!;
  const close = async (tabs: PreviewTab[]) => {
    const closing = onClose ? await onClose(tabs) : tabs;
    if (closing.length === 0) return;
    updatePreview(state => closing.reduce((next, tab) => closePreview(next, tab.id), state));
    if (onEmptied && getPreview().tabs.length === 0) onEmptied();
  };
  const closeIds = (ids: string[]) => { void close(preview.tabs.filter(tab => ids.includes(tab.id))); };
  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || ofInputMethod(event)) return;
    if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'w') {
      event.preventDefault();
      event.stopPropagation();
      void close([active]);
    }
  };
  const keep = (id: string) => updatePreview(state => pinPreview(state, id));
  return (
    <div
      className="p2-preview p8"
      hidden={hidden}
      data-testid="panel2-preview"
      tabIndex={-1}
      onPointerDownCapture={() => onFocus?.()}
      onFocusCapture={() => onFocus?.()}
      onKeyDown={onKeyDown}
    >
      <PanelTabs
        testId="preview-tabs"
        label={t('panel2.preview')}
        tabs={preview.tabs.map(tab => {
          const shown = face(tab);
          return {
            id: tab.id,
            face: {
              ...shown,
              tooltip: tab.ephemeral ? `${shown.tooltip ?? shown.title}\n${t('sheet.preview.singleClick')}` : shown.tooltip,
              dot: unsaved(tab) ? 'dirty' : shown.dot === 'dirty' ? null : shown.dot,
            },
            passing: tab.ephemeral,
            page: `preview-page-${encodeURIComponent(tab.id)}`,
            testId: `preview-tab-${tab.id}`,
            closeTestId: `preview-close-${tab.id}`,
          };
        })}
        activeId={active.id}
        tabMenu={id => {
          const tab = preview.tabs.find(candidate => candidate.id === id)!;
          const own = menu?.(tab) ?? [];
          return [
            ...(tab.ephemeral ? [{ id: 'keep', label: t('tabs.keep'), onSelect: () => keep(id) }] : []),
            ...closeEntries(t, id, preview.tabs.map(candidate => candidate.id), closeIds),
            ...(own.length > 0 ? [{ kind: 'separator' as const, id: 'sep-own' }, ...own] : []),
          ];
        }}
        onActivate={id => updatePreview(state => activatePreview(state, id))}
        onKeep={keep}
        onClose={id => closeIds([id])}
        onReorder={(id, index) => updatePreview(state => movePreview(state, id, index))}
      />
      {preview.tabs.filter(tab => (tab === active && !hidden) || unsaved(tab)).map(tab => (
        <div key={tab.id} className="p8-body" role="tabpanel" id={`preview-page-${encodeURIComponent(tab.id)}`}
             data-testid={tab === active ? 'preview-body' : undefined} data-tab={tab.id} hidden={tab !== active}>
          <TabInFrontContext.Provider value={tab === active && !hidden}>{render(tab)}</TabInFrontContext.Provider>
        </div>
      ))}
    </div>
  );
}
