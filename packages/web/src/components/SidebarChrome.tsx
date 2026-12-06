import type { DragEvent } from 'react';
import { ChevronDown, ChevronRight, Plus } from 'lucide-react';
import { ICON_SIZE_SMALL } from '@gian/chat-ui';
import type { Mode } from './Topbar.js';

export type SidebarListMode = Extract<Mode, 'sessions' | 'tasks'>;

/* Panel 1 chrome: the collapsible section labels. The Chats list (0.7.0)
 * has no Repos/Tasks switch; navigation between sections lives in the left
 * rail (NavRail). */

/** Rail list display cap (2026-09-06 owner call; 2026-09-08 extended to the
 *  Tasks rail): groups show 5 rows up front, Show more reveals 10 more per
 *  click. View-only — the underlying order/drag model is untouched. */
export const GROUP_INITIAL_SHOWN = 5;
export const GROUP_SHOW_MORE_STEP = 10;

/** Codex-style collapsible section label (2026-09-07 sidebar-section
 *  refactor): a plain grey label at rest; hover reveals the collapse caret
 *  right after the label text and an optional "+" on the right (In progress → new
 *  task, Repos → new Repo — only those two sections carry one). Click, Enter,
 *  or Space toggles the section. Structured like `.sb-group`: a div with
 *  role="button", never a <button> wrapping the inner "+". `dropProps` lets a
 *  section double as a drop target (the Tasks Untasked header accepts
 *  task→standalone drops). */
export function SidebarSection({
  label,
  count,
  collapsed,
  onToggle,
  onAdd,
  addTitle,
  testid,
  className = '',
  dropProps,
}: {
  label: string;
  /** Shown after the label ("Needs you 2"). */
  count?: number;
  collapsed: boolean;
  onToggle: () => void;
  onAdd?: () => void;
  addTitle?: string;
  testid: string;
  /** Extra classes appended after `sb-section` (e.g. ` dnd-assign-target`). */
  className?: string;
  dropProps?: {
    onDragOver?: (event: DragEvent<HTMLElement>) => void;
    onDrop?: (event: DragEvent<HTMLElement>) => void;
  };
}) {
  return (
    <div
      className={`sb-section${className}`}
      role="button"
      tabIndex={0}
      aria-expanded={!collapsed}
      data-testid={testid}
      onClick={onToggle}
      onKeyDown={event => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onToggle();
        }
      }}
      {...(dropProps ?? {})}
    >
      <span className="sb-section-label">{label}</span>
      {count !== undefined && <span className="sb-section-count">{count}</span>}
      <span className="sb-caret">
        {collapsed
          ? <ChevronRight size={ICON_SIZE_SMALL} aria-hidden />
          : <ChevronDown size={ICON_SIZE_SMALL} aria-hidden />}
      </span>
      {onAdd && (
        <span className="sb-section-acts">
          <button
            type="button"
            className="sb-act"
            data-testid={`${testid}-add`}
            aria-label={addTitle}
            title={addTitle}
            onClick={event => { event.stopPropagation(); onAdd(); }}
          >
            <Plus size={ICON_SIZE_SMALL} aria-hidden />
          </button>
        </span>
      )}
    </div>
  );
}

