import { useT } from '../i18n/index.js';

/**
 * The IM sidebar while this Host's conversation reads are not there (0.8 M8):
 * a one-line wait while the probe runs, then a short note with the way to
 * Bots & Sessions. It replaces the 0.7 Messages list, which used to stand in
 * for IM here. Bots, their sessions and coding sessions stay in Bots &
 * Sessions, so nothing local goes missing.
 */
export function ImUnavailable({ state, onOpenBots }: {
  state: 'pending' | 'unavailable';
  onOpenBots: () => void;
}) {
  const t = useT();
  return (
    <div className="im-unavailable" data-testid="im-unavailable" data-state={state} role="status">
      {state === 'pending' ? (
        <p className="im-unavailable-wait">{t('im.unavailable.loading')}</p>
      ) : (
        <>
          <p className="im-unavailable-title">{t('im.unavailable.title')}</p>
          <p className="im-unavailable-body">{t('im.unavailable.body')}</p>
          <button type="button" className="btn sm secondary" data-testid="im-unavailable-open-bots" onClick={onOpenBots}>
            {t('im.unavailable.openBots')}
          </button>
        </>
      )}
    </div>
  );
}
