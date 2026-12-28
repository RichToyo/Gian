/** Letters typed one after the other jump to what starts with them, as in the
 *  Mac's own menus and selects. */
const TIME = 800;

export interface Letters {
  /** A word is being spelled: a space belongs to it. */
  spelling: () => boolean;
  /** The next item that starts with what was typed, or null. */
  next: <Item extends { label: string; disabled?: boolean }>(key: string, items: readonly Item[], at: number) => Item | null;
}

export function letterKeys(): Letters {
  let typed = '';
  let last = 0;
  const spelling = () => typed !== '' && performance.now() - last < TIME;
  return {
    spelling,
    next: (key, items, at) => {
      typed = (spelling() ? typed : '') + key.toLocaleLowerCase();
      last = performance.now();
      // The same letter again goes on to the next one that starts with it.
      const start = [...typed].every(char => char === typed[0]) ? typed[0]! : typed;
      const from = Math.max(at, 0) + (start.length === 1 ? (at < 0 ? 0 : 1) : 0);
      return [...items.slice(from), ...items.slice(0, from)].find(item => !item.disabled && item.label.toLocaleLowerCase().startsWith(start)) ?? null;
    },
  };
}
