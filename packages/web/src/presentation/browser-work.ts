import type { MessageKey } from '../i18n/index.js';

/** Who works in the Browser and in how many tabs, in words (v0.8.6). `agents`:
 *  tab → session. An agent whose session has no name here is "an agent", never
 *  an id. */
export function browserWork(t: (key: MessageKey) => string, agents: ReadonlyMap<string, string | null>, nameOf: (sessionId: string) => string | null): string {
  const sessions = [...new Set(agents.values())];
  const names = [...new Set(sessions.map(id => (id === null ? null : nameOf(id))).filter(name => name !== null))];
  const nobody = sessions.length > 1 ? t('browser.work.agents').replace('{n}', String(sessions.length)) : t('browser.work.someone');
  const who = names.length > 0 ? names.slice(0, 2) : [nobody];
  const rest = names.length > 0 ? sessions.length - who.length : 0;
  if (rest > 0) who.push(rest === 1 ? t('browser.work.another') : t('browser.work.more').replace('{n}', String(rest)));
  const list = who.length < 2 ? who[0]! : `${who.slice(0, -1).join(', ')} ${t('browser.work.and')} ${who.at(-1)}`;
  const say = sessions.length > 1 ? 'browser.work.several' : agents.size === 1 ? 'browser.work.one' : 'browser.work.many';
  return t(say).split('{n}').join(String(agents.size)).split('{who}').join(list);
}

/** The same for one tab. */
export const tabWork = (t: (key: MessageKey) => string, name: string | null): string =>
  t('browser.work.tab').split('{who}').join(name ?? t('browser.work.someone'));
