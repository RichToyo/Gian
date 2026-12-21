import { MessagesSquare } from 'lucide-react';
import { useT } from '../i18n/index.js';
import { Button, EmptyState } from '../ui/index.js';

/**
 * The IM sidebar while this Host's conversation reads are not there (0.8 M8):
 * a one-line wait while the probe runs, then a short note with the way to
 * Bots & Sessions. It replaces the 0.7 Messages list, which used to stand in
 * for IM here. Bots, their sessions and coding sessions stay in Bots &
 * Sessions, so nothing local goes missing.
 *
 * v0.8.2 (im.md change #13): the note is the shared empty state
 * (`ui/EmptyState`, kind `unavailable`) with its one secondary action.
 */
export function ImUnavailable({ state, onOpenBots }: {
  state: 'pending' | 'unavailable';
  onOpenBots: () => void;
}) {
  const t = useT();
  if (state === 'pending') {
    return (
      <div className="im-unavailable" data-testid="im-unavailable" data-state={state} role="status">
        <p className="im-unavailable-wait">{t('im.unavailable.loading')}</p>
      </div>
    );
  }
  return (
    <EmptyState kind="unavailable" className="im-unavailable-empty" data-testid="im-unavailable" data-state={state} role="status"
                icon={<MessagesSquare />} title={t('im.unavailable.title')} description={t('im.unavailable.body')}
                action={(
                  <Button size="sm" data-testid="im-unavailable-open-bots" onClick={onOpenBots}>
                    {t('im.unavailable.openBots')}
                  </Button>
                )} />
  );
}
