/**
 * Which bots' connectors have to be read again: one was added, edited or
 * unbound here, or the Host says that one's history changed
 * (`connectors:changed`). The connectors themselves are in
 * `connectors8/inbound.ts`; a token is nowhere but in the dialog that shows it.
 */
const listeners = new Set<(botId: string | null) => void>();

/** `botId` null: any of them. */
export function notifyConnectorsChanged(botId: string | null = null): void {
  for (const listener of [...listeners]) listener(botId);
}

export function onConnectorsChanged(listener: (botId: string | null) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
