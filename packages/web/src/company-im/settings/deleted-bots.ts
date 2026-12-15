/**
 * Names of published bots deleted on this Mac, kept until the server confirms
 * their removal, so a "Removal failed" row can say which bot it is. The Host's
 * S5 bot list carries only the id and sync state (R6.H); a `display_name` from
 * the adapter wins over this local note.
 */
const KEY = 'gian.v08.deletedBotNames';

function read(): Record<string, string> {
  try {
    const value = JSON.parse(localStorage.getItem(KEY) ?? '{}') as unknown;
    return value && typeof value === 'object' ? value as Record<string, string> : {};
  } catch { return {}; }
}

function write(names: Record<string, string>): void {
  try { localStorage.setItem(KEY, JSON.stringify(names)); } catch { /* memory only */ }
}

export function rememberDeletedBot(id: string, name: string): void {
  write({ ...read(), [id]: name });
}

export function deletedBotName(id: string): string | undefined {
  return read()[id];
}

/** Drop notes for bots the server no longer lists at all (their removal is done). */
export function pruneDeletedBots(listedIds: readonly string[]): void {
  const names = read();
  const kept = Object.fromEntries(Object.entries(names).filter(([id]) => listedIds.includes(id)));
  if (Object.keys(kept).length !== Object.keys(names).length) write(kept);
}

/** What to call a bot in a company IM row: adapter name, local bot, deleted note, else "Deleted bot". */
export function companyBotName(id: string, adapterName: string | null | undefined, localName: string | undefined): string {
  return adapterName || localName || deletedBotName(id) || 'Deleted bot';
}
