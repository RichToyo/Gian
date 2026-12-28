/** The window's tabs as somebody sees them: the row shows from the second on. */
const row = () => [...document.querySelectorAll<HTMLElement>('[data-testid="window-tabs"] [role="tab"]')];

/** What the tab in front shows, by its id; null in an empty window. */
export const frontTab = (): string | null =>
  document.querySelector<HTMLElement>('.pane.focused .pane-body:not([hidden])')?.dataset.tabPage ?? null;

/** Every open tab, left to right. */
export const openTabs = (): string[] => {
  const tabs = row().map(tab => tab.dataset.tabId!);
  const front = frontTab();
  return tabs.length > 0 ? tabs : front ? [front] : [];
};
