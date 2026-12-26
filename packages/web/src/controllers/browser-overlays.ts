// Include the scrim itself: a centered dialog may miss the browser while
// its modal backdrop still covers it. History and agent lists are inline.
const selector = [
  '[role="dialog"]', '[role="alertdialog"]', '[role="menu"]',
  '[role="listbox"]:not(.h-list):not(.gear8-agents)', 'dialog[open]',
  '.avatar-pop', '.popover', '.ctx-menu', '.pal-overlay', '.ui-scrim',
  '.confirm-overlay', '.ws-dialog-backdrop', '.cv-modal-back',
  '.psd-backdrop', '.changes-menu-backdrop', '.h-menu-backdrop', '.schedule-confirm-overlay',
  '.a8-sheet-layer',
  // Floating layers without a dialog or menu role that may reach over Panel 2:
  // toasts (Panel 2 fullscreen shows them itself), the context tooltip, the
  // selection toolbars, a dragged tab, and the file editor's fixed widgets.
  '.ui-toast', '.fork-toast', '[role="tooltip"]', '.composer-format-toolbar', '.transcript-selection-actions',
  '.tab-ghost', '.suggest-widget', '.parameter-hints-widget',
  // Browser panel layers drawn inside its own stage (menus, the failed-load
  // state): they always cover the page, whatever their measured box.
  '[data-browser-overlay]',
].join(',');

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
        // A dragged tab is itself aria-hidden, and on screen.
        const from = element.classList.contains('tab-ghost') ? element.parentElement : element;
        if (from?.closest('[hidden], [aria-hidden="true"]')) continue;
        if (element.classList.contains('browser-menu') || element.hasAttribute('data-browser-overlay')) {
          if (element.parentElement === viewport.parentElement) return true;
          continue;
        }
        const box = element.getBoundingClientRect();
        if (box.width <= 0 || box.height <= 0 || rect.width <= 0 || rect.height <= 0
          || box.right <= rect.left || box.left >= rect.right
          || box.bottom <= rect.top || box.top >= rect.bottom) continue;
        const style = getComputedStyle(element);
        if (style.visibility !== 'hidden' && style.display !== 'none') return true;
      }
      return false;
    },
  };
}
