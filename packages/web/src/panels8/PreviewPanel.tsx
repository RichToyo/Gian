import { useLayoutEffect, useRef, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import { FileText, GitCommitHorizontal, GitCompareArrows, Image as ImageIcon, MessagesSquare, SquareSplitHorizontal, X } from 'lucide-react';
import { useT } from '../i18n/index.js';
import { PreviewEmptyState } from '../components/shell/PreviewEmptyState.js';
import { useDirtyTabs } from '../workbench/dirty-tabs.js';
import { activatePreview, closePreview, getPreview, pinPreview, previewPageId, updatePreview, usePreview, type PreviewRef, type PreviewTab } from './preview-model.js';
import '../styles/panels-v08.css';
import { previewKind } from './shared-file.js';

function tabIcon(ref: PreviewRef, name: string) {
  if (ref.kind === 'sidechat') return MessagesSquare;
  if (ref.kind === 'split') return SquareSplitHorizontal;
  if (ref.kind === 'attachment') return previewKind(name, ref.type ?? '') === 'image' || !ref.type ? ImageIcon : FileText;
  if (ref.kind === 'doc' && /^diff[:\s]/i.test(name)) return GitCompareArrows;
  if (ref.kind === 'doc' && /^commit[:\s]/i.test(name)) return GitCommitHorizontal;
  return FileText;
}

/**
 * Panel 2 › Preview (mock 8): its own tab bar (only tabs; ephemeral tabs in
 * italics, a double click pins), then the active tab's content, rendered by
 * the App with the same views Panel 1 uses. With no tabs, the one-line
 * empty state. A page with unsaved text stays mounted behind the others, as
 * in the window's tabs.
 */
export function PreviewPanel({ hidden = false, title, render, onCloseTab, onEmptied, onFocus }: {
  /** The panel shows something else (or nothing); only unsaved pages stay. */
  hidden?: boolean;
  /** The tab's label (the App knows file, doc and Side Chat names). */
  title: (tab: PreviewTab) => string;
  render: (tab: PreviewTab) => ReactNode;
  /** Closing may need a confirm (a Side Chat, unsaved text); return false to keep it. */
  onCloseTab?: (tab: PreviewTab) => Promise<boolean> | boolean;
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
  // More tabs than fit scroll in the row: the one in front is kept in view.
  const rowRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const row = rowRef.current;
    const front = row?.querySelector('.p8-tab.on')?.getBoundingClientRect();
    if (!row || !front || row.scrollWidth <= row.clientWidth) return;
    const { left, right } = row.getBoundingClientRect();
    if (front.left < left + 8) row.scrollLeft -= left + 8 - front.left;
    else if (front.right > right - 4) row.scrollLeft += front.right - right + 4;
  }, [preview.activeId, preview.tabs.length, hidden]);
  if (preview.tabs.length === 0) return <PreviewEmptyState />;
  const active = preview.tabs.find(tab => tab.id === preview.activeId) ?? preview.tabs.at(-1)!;
  const close = async (tab: PreviewTab) => {
    if (onCloseTab && !(await onCloseTab(tab))) return;
    updatePreview(state => closePreview(state, tab.id));
    if (onEmptied && getPreview().tabs.length === 0) onEmptied();
  };
  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || event.nativeEvent.isComposing) return;
    if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'w') {
      event.preventDefault();
      event.stopPropagation();
      void close(active);
    }
  };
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
      <div ref={rowRef} className="p8-tabs" role="tablist" aria-label={t('panel2.preview')} data-testid="preview-tabs">
        {preview.tabs.map(tab => {
          const name = title(tab);
          const Icon = tabIcon(tab.ref, name);
          const on = tab.id === active.id;
          return (
            <div key={tab.id} className={`p8-tab${on ? ' on' : ''}${tab.ephemeral ? ' ephemeral' : ''}${unsaved(tab) ? ' dirty' : ''}`} data-testid={`preview-tab-${tab.id}`}
                 data-ephemeral={tab.ephemeral || undefined}>
              <button type="button" role="tab" aria-selected={on} className="p8-tab-main"
                      title={tab.ephemeral ? `${name} — ${t('sheet.preview.singleClick')}` : name}
                      onClick={() => updatePreview(state => activatePreview(state, tab.id))}
                      onDoubleClick={() => updatePreview(state => pinPreview(state, tab.id))}>
                <Icon aria-hidden />
                <span>{name}</span>
                {unsaved(tab) && <span className="visually-hidden">{t('tabs.dot.dirty')}</span>}
              </button>
              <button type="button" className="p8-tab-x" aria-label={`${t('tabs.close')} ${name}`} data-testid={`preview-close-${tab.id}`}
                      onClick={() => { void close(tab); }}>
                <X aria-hidden />
              </button>
            </div>
          );
        })}
      </div>
      {preview.tabs.filter(tab => (tab === active && !hidden) || unsaved(tab)).map(tab => (
        <div key={tab.id} className="p8-body" data-testid={tab === active ? 'preview-body' : undefined} data-tab={tab.id} hidden={tab !== active}>
          {render(tab)}
        </div>
      ))}
    </div>
  );
}

