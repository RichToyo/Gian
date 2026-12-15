import { Eye } from 'lucide-react';
import { useT } from '../../i18n/index.js';

/**
 * Panel 2 › Preview with no tabs (Rev 4 #5, Rev 5): one quiet line. File,
 * diff and Side Chat previews arrive in M9; until then Preview is a mode
 * with its own (empty) tab list.
 */
export function PreviewEmptyState() {
  const t = useT();
  return (
    <div className="p2-preview" data-testid="panel2-preview">
      <div className="p2-preview-empty" role="status" data-testid="panel2-preview-empty">
        <Eye aria-hidden />
        <span>{t('panel2.previewEmpty')}</span>
      </div>
    </div>
  );
}
