import { fireEvent, screen } from '@testing-library/react';

/** What the app's select (src/ui/Select.tsx) offers. Its menu is only there
 *  while it is open, so these open it and close it again. */
const rows = (select: HTMLElement) => {
  if (select.getAttribute('aria-expanded') !== 'true') fireEvent.click(select);
  return [...screen.getByTestId('select-menu').querySelectorAll<HTMLElement>('[data-entry]')];
};

export function optionsOf(select: HTMLElement): { value: string; label: string; disabled: boolean }[] {
  const options = rows(select).map(row => ({
    value: row.dataset.entry!,
    label: row.querySelector('.ui-menu-label')?.textContent ?? row.textContent ?? '',
    disabled: row.getAttribute('aria-disabled') === 'true' || (row as HTMLButtonElement).disabled,
  }));
  fireEvent.click(select);
  return options;
}

/** Picks an option by its value or its name. */
export function choose(select: HTMLElement, option: string): void {
  const all = rows(select);
  const row = all.find(one => one.dataset.entry === option)
    ?? all.find(one => (one.querySelector('.ui-menu-label')?.textContent ?? one.textContent) === option);
  if (!row) throw new Error(`No option ${option} in: ${all.map(one => one.dataset.entry).join(', ')}`);
  fireEvent.click(row);
}
