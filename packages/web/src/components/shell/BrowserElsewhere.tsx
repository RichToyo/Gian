import { Globe } from 'lucide-react';
import { useT } from '../../i18n/index.js';
import { Button, cx, EmptyState } from '../../ui/index.js';

/** Panel 2 › Browser in a window that doesn't have it (v0.8.8, browser-here.ts).
 *  `landing`: it is on its way, and this stays over its place until it is there. */
export function BrowserElsewhere({ landing, onBring }: { landing: boolean; onBring: () => void }) {
  const t = useT();
  return (
    <div className={cx('p2-preview', landing && 'is-over')} data-testid="panel2-browser-elsewhere">
      <EmptyState icon={<Globe />} title={t('panel2.browserElsewhere')} role="status"
                  action={<Button onClick={onBring}>{t('panel2.browserBring')}</Button>} />
    </div>
  );
}
