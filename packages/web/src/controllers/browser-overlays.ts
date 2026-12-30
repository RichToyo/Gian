// Include the scrim itself: a centered dialog may miss the browser while
// its modal backdrop still covers it. History and agent lists are inline.
const selector = [
  '[role="dialog"]', '[role="alertdialog"]', '[role="menu"]',
  '[role="listbox"]:not(.h-list)', 'dialog[open]',
  '.pal-overlay', '.ui-scrim',
  // Floating layers without a dialog or menu role that may reach over Panel 2:
  // toasts (Panel 2 fullscreen shows them itself), the context tooltip, the
  // selection toolbars, a dragged tab, and the file editor's fixed widgets.
  '.ui-toast', '[role="tooltip"]', '.composer-format.is-float', '.ui-menu.suggest', '.composer-drop', '.transcript-selection-actions',
  '.tab-ghost', '.suggest-widget', '.parameter-hints-widget',
  // The sidebar over a narrow window, and what is beside it.
  '.side-cover',
  // Browser panel layers drawn inside its own stage (find, the failed-load
  // state): they always cover the page, whatever their measured box.
  '[data-browser-overlay]',
].join(',');

/** Beside the page is not over it: at an interface zoom other than 100% the edge
 *  of a tooltip that was put there differs from the page's in the last digits. */
const TOUCHING = 0.1;

export function observeBrowserOverlays(viewport: HTMLElement, sync: () => void) {
  // Track only candidates. The panel's existing layout loop rechecks their
  // geometry during animations without querying the whole document per frame.
  const candidates = new Set(document.body.querySelectorAll(selector));
  const observer = new MutationObserver(records => {
    let changed = false;
    for (const record of records) {
      if (record.type === 'attributes' && record.target instanceof Element) {
        if (record.target.matches(selector)) {
          candidates.add(record.target);
          changed = true;
        } else if (candidates.delete(record.target)) changed = true;
      }
      for (const node of record.addedNodes) {
        if (!(node instanceof Element)) continue;
        if (node.matches(selector)) {
          candidates.add(node);
          changed = true;
        }
        for (const child of node.querySelectorAll(selector)) {
          candidates.add(child);
          changed = true;
        }
      }
    }
    for (const element of candidates) {
      if (!element.isConnected) {
        candidates.delete(element);
        changed = true;
      }
    }
    if (changed) sync();
  });
  observer.observe(document.body, {
    childList: true, subtree: true, attributes: true, attributeFilter: ['role', 'class', 'open', 'data-browser-overlay'],
  });
  return {
    disconnect: () => observer.disconnect(),
    intersects(rect: DOMRect): boolean {
      for (const element of candidates) {
        // A dragged tab, the place to drop files on and that cover are themselves aria-hidden, and on screen.
        const from = element.matches('.tab-ghost, .composer-drop, .side-cover') ? element.parentElement : element;
        if (from?.closest('[hidden], [aria-hidden="true"]')) continue;
        if (element.hasAttribute('data-browser-overlay')) {
          if (element.parentElement === viewport.parentElement) return true;
          continue;
        }
        const box = element.getBoundingClientRect();
        if (box.width <= 0 || box.height <= 0 || rect.width <= 0 || rect.height <= 0
          || box.right <= rect.left + TOUCHING || box.left >= rect.right - TOUCHING
          || box.bottom <= rect.top + TOUCHING || box.top >= rect.bottom - TOUCHING) continue;
        const style = getComputedStyle(element);
        if (style.visibility !== 'hidden' && style.display !== 'none') return true;
      }
      return false;
    },
  };
}
