import { useSyncExternalStore } from 'react';

/**
 * Connector tokens the owner was just given (issued or rotated in this
 * window). The Host keeps only a hash, so a token can be copied or used for
 * a test event only until the window closes; it is never stored.
 */
const tokens = new Map<string, string>();
let revision = 0;
const listeners = new Set<() => void>();

function emit(): void {
  revision += 1;
  for (const listener of listeners) listener();
}

export function rememberConnectorToken(bindingId: string, token: string): void {
  tokens.set(bindingId, token);
  emit();
}

export function connectorToken(bindingId: string): string | null {
  return tokens.get(bindingId) ?? null;
}

/** A connector was issued, rotated or revoked: lists re-read. */
export function notifyConnectorsChanged(): void {
  emit();
}

export function useConnectorsRevision(): number {
  return useSyncExternalStore(
    listener => { listeners.add(listener); return () => listeners.delete(listener); },
    () => revision,
    () => revision,
  );
}

export function __resetConnectorTokensForTests(): void {
  tokens.clear();
  emit();
}
