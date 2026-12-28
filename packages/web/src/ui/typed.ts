/**
 * What somebody has typed into a dialog (v0.8.5): the text of each field when
 * they came to it and now, also of a field that a step took away since. What
 * the app fills in by itself (a default that arrives late) is not typed; what
 * it puts there for somebody (a trimmed paste, a folder they chose) is.
 * Read from the page, so a secret stays out of the app's state.
 */
const TEXT = 'input:not([type="checkbox"], [type="radio"], [type="range"], [type="file"], [type="hidden"], [type="search"], [data-search]), textarea, [contenteditable="true"]';

/** A field that is gone from the page still has its text. */
const textOf = (field: Element): string =>
  field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement ? field.value : field.textContent ?? '';
const nameOf = (field: Element): string | null =>
  field.getAttribute('data-testid') ?? field.getAttribute('name') ?? field.getAttribute('aria-label');

interface Known { was: string; touched: boolean }

export interface Typed {
  /** The fields that are there, as they are. */
  look: (root: Element | null) => void;
  /** Somebody typed into this one, pasted, or pressed a button beside it. */
  note: (target: EventTarget | null) => void;
  /** Whether closing would lose something. */
  any: () => boolean;
}

export function watchTyped(): Typed {
  const fields = new Map<Element, Known>();
  const knownOf = (field: Element): Known => {
    const known = fields.get(field);
    if (known) return known;
    // The same field once more: a step that comes back brings a new element.
    const name = nameOf(field);
    const before = name === null ? undefined : [...fields].find(([other]) => !other.isConnected && nameOf(other) === name);
    const now = before?.[1] ?? { was: textOf(field), touched: false };
    if (before) fields.delete(before[0]);
    fields.set(field, now);
    return now;
  };
  return {
    look: root => {
      for (const field of root?.querySelectorAll(TEXT) ?? []) {
        const known = knownOf(field);
        if (!known.touched) known.was = textOf(field);
      }
    },
    note: target => {
      if (!(target instanceof Element)) return;
      const field = target.closest(TEXT) ?? (target.closest('button') && target.closest('.ui-field')?.querySelector(TEXT));
      if (field) knownOf(field).touched = true;
    },
    any: () => [...fields].some(([field, known]) => known.touched && textOf(field) !== known.was),
  };
}
