/** Agents (WP4, issue #146): the order of the Catalog entries and the logo of one.
 *  What an entry's state means is in ./proxy-model.ts. */
import type { ProxyCatalogItem } from '@gian/shared';

/** Order Catalog entries alphabetically by display name (case-insensitive),
 *  using lowercase `pluginId` as a deterministic tie-breaker. */
export function sortCatalogItems<T extends Pick<ProxyCatalogItem, 'displayName' | 'pluginId'>>(
  items: readonly T[],
): T[] {
  return [...items].sort((left, right) => {
    const leftName = left.displayName.trim().toLowerCase();
    const rightName = right.displayName.trim().toLowerCase();
    if (leftName !== rightName) return leftName < rightName ? -1 : 1;
    const leftId = left.pluginId.trim().toLowerCase();
    const rightId = right.pluginId.trim().toLowerCase();
    if (leftId !== rightId) return leftId < rightId ? -1 : 1;
    return 0;
  });
}

/** What the logo of an Agent is drawn from; without one it is the initial of its name. */
export interface ProxyLogoDisplay {
  name: string;
  tagline: string;
  logo: { light: string; dark: string } | null;
}
