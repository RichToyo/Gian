import { keyText, type KeyId } from '../src/shortcut-prefs.js';

/** What the tooltip of a control says, its shortcut after two spaces. */
export const tipOf = (element: Element): string => {
  const { tip = '', tipKey } = (element as HTMLElement).dataset;
  return tipKey ? `${tip}  ${keyText(tipKey as KeyId)}` : tip;
};

/** The item the keyboard is on. The open menu keeps the focus and names it
 *  (`aria-activedescendant`); a menu with a filter keeps it in the field. */
export const chosenItem = (): HTMLElement | null => {
  const id = document.activeElement?.getAttribute('aria-activedescendant');
  return id ? document.getElementById(id) : null;
};

// jsdom has no PointerEvent: a MouseEvent carries the place and the buttons.
if (typeof window.PointerEvent === 'undefined') {
  window.PointerEvent = class extends MouseEvent {
    readonly pointerType: string;
    constructor(type: string, init: PointerEventInit = {}) { super(type, init); this.pointerType = init.pointerType ?? 'mouse'; }
  } as unknown as typeof PointerEvent;
}
