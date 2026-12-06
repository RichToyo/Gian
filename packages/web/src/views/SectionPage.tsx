import type { CSSProperties, ReactNode } from 'react';
import { ChevronLeft } from 'lucide-react';
import { RailSplitter, type RailLayoutController } from '../components/RailLayout.js';

/**
 * The layout every left-rail section shares with Chats: the section's list in
 * Panel 1 (same width, resize seam and collapse as the conversation list)
 * and the selected item in Panel 2. The caller renders Panel 2 itself,
 * usually a `.main` card; Panel 3 and the right rail stay App-owned.
 */
export function SectionPage({
  railLayout,
  list,
  listLabel,
  className = '',
  children,
}: {
  railLayout: RailLayoutController;
  /** Panel 1 content: the section's title row and list. */
  list: ReactNode;
  listLabel: string;
  className?: string;
  /** Panel 2. */
  children: ReactNode;
}) {
  return (
    <div
      className={`view section-view ${className}${railLayout.collapsed ? ' rail-collapsed' : ''}`.trim()}
      style={{ '--rail-w': `${railLayout.width}px` } as CSSProperties}
    >
      {!railLayout.collapsed && (
        <aside className="sidebar section-list" aria-label={listLabel} data-testid="section-list">
          {list}
        </aside>
      )}
      <RailSplitter onMouseDown={railLayout.onMouseDown} ariaLabel={`Resize ${listLabel}`} />
      {children}
    </div>
  );
}

/** The title row of a section's own list (or of a page inside one, with a
 *  way back), and optional actions. */
export function SectionListHead({
  title,
  actions,
  onBack,
  backLabel,
}: {
  title: string;
  actions?: ReactNode;
  /** A page inside a section (Agents under Settings): back to its list. */
  onBack?: () => void;
  backLabel?: string;
}) {
  return (
    <div className="section-list-head">
      {onBack && (
        <button type="button" className="section-list-back" data-testid="section-list-back"
                aria-label={backLabel} title={backLabel} onClick={onBack}>
          <ChevronLeft aria-hidden />
        </button>
      )}
      <h2 className="section-list-title">{title}</h2>
      {actions && <span className="section-list-actions">{actions}</span>}
    </div>
  );
}
