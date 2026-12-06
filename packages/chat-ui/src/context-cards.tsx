import { useState } from 'react';
import { ChevronRight, FileIcon, FileText, Folder, MessageSquare, SquareMousePointer, X } from 'lucide-react';
import type { MessageContextItem } from '@gian/shared';
import { ICON_SIZE_SMALL } from './icons.js';
import { formatBytes } from './utils.js';
import { useChatUiT } from './i18n.js';

const PREVIEW_LINES = 30;

export function ContextCards({
  items,
  onRemove,
  className = '',
}: {
  items: MessageContextItem[];
  onRemove?: (id: string) => void;
  className?: string;
}) {
  const t = useChatUiT();
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  if (items.length === 0) return null;

  return (
    <div className={`context-cards${className ? ` ${className}` : ''}`}>
      {items.map(item => {
        const open = expanded.has(item.id);
        const expandable = item.type !== 'folder' && item.type !== 'file' && item.type !== 'session';
        const label = item.type === 'folder' || item.type === 'file'
          ? item.name
          : item.type === 'session'
            ? item.title
            : item.type === 'browserElement'
              ? t('composer.context.browserElement')
              : item.origin === 'selection'
                ? t('composer.context.quote')
                : t('composer.context.pastedText');
        const meta = item.type === 'folder' || item.type === 'file'
          ? item.path
          : item.type === 'session'
            ? (item.workspaceName ?? t('composer.context.session'))
            : item.type === 'browserElement'
              ? item.selector
              : t('composer.context.pastedMeta')
                  .replace('{lines}', String(item.lineCount))
                  .replace('{size}', formatBytes(item.byteSize));
        const title = item.type === 'browserElement'
          ? `${item.pageTitle || item.pageUrl}\n${item.pageUrl}\n${item.selector}`
          : meta;
        const cardBody = (
          <>
            <span className="context-card-icon" aria-hidden="true">
              {item.type === 'folder' ? <Folder />
                : item.type === 'file' ? <FileIcon />
                : item.type === 'session' ? <MessageSquare />
                : item.type === 'browserElement' ? <SquareMousePointer />
                : <FileText />}
            </span>
            <span className="context-card-copy">
              <span className="context-card-label">{label}</span>
              <span className="context-card-meta">{meta}</span>
            </span>
            {expandable && (
              <span className={`context-card-caret${open ? ' is-open' : ''}`} aria-hidden="true">
                <ChevronRight size={ICON_SIZE_SMALL} />
              </span>
            )}
          </>
        );
        return (
          <div key={item.id} className={`context-card is-${item.type}`}>
            {expandable ? (
              <button
                type="button"
                className="context-card-main"
                title={title}
                aria-expanded={open}
                onClick={() => setExpanded(previous => {
                    const next = new Set(previous);
                    if (next.has(item.id)) next.delete(item.id);
                    else next.add(item.id);
                    return next;
                  })}
              >
                {cardBody}
              </button>
            ) : (
              <div className="context-card-main" title={title}>{cardBody}</div>
            )}
            {onRemove && (
              <button
                type="button"
                className="context-card-remove"
                onClick={() => onRemove(item.id)}
                aria-label={t('composer.context.remove')}
              >
                <X size={ICON_SIZE_SMALL} aria-hidden />
              </button>
            )}
            {expandable && open && (
              <pre className="context-card-preview">{
                (item.type === 'browserElement'
                  ? `${item.pageTitle || item.pageUrl}\n${item.pageUrl}\n\n${item.snippet}`
                  : item.type === 'pastedText'
                    ? item.text
                    : '')
                  .split(/\r\n|\r|\n/)
                  .slice(0, PREVIEW_LINES)
                  .join('\n')
              }</pre>
            )}
          </div>
        );
      })}
    </div>
  );
}
