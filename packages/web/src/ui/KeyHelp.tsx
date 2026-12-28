import { useT } from '../i18n/index.js';

/** The line under a list that is used with the keys while you type: what the
 *  arrows, Enter and Escape do (the search, the list of the composer). */
export function KeyHelp() {
  const t = useT();
  return <div className="ui-key-help" aria-hidden>{(['move', 'pick', 'close'] as const).map(key => <span key={key}>{t(`ui.keys.${key}`)}</span>)}</div>;
}
