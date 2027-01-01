// New Session in front when the app starts: it waits for the folders, because its words belong to one of them (v0.8.8).
import { waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { typeInlineComposer } from './inline-composer-test-utils.js';
import { resetMockWebSockets } from './setup.js';
import { bootApp, here, resetApp } from './window-app.js';

beforeEach(() => { localStorage.clear(); localStorage.setItem('gian.gettingStarted.hidden', '1'); });
afterEach(resetApp);

const box = () => {
  const found = document.querySelector<HTMLElement>('.pane.focused .pane-body:not([hidden]) [contenteditable="true"]');
  if (!found) throw new Error('no text box');
  return found;
};
/** What the app keeps while somebody writes there. */
async function written(): Promise<Array<[string, string]>> {
  const { user, unmount } = await bootApp();
  await user.keyboard('{Meta>}n{/Meta}');
  typeInlineComposer(await waitFor(box), 'Tidy the importer');
  await waitFor(() => expect(Object.values(localStorage).join()).toContain('Tidy the importer'));
  await waitFor(() => expect(localStorage.getItem('gian.ide.layout.v1')).toContain('new-chat'));
  unmount();
  return Object.entries(localStorage);
}

it('has the words of last time', async () => {
  const kept = await written();
  // The app starts anew, with the same storage.
  resetMockWebSockets();
  localStorage.clear();
  for (const [key, value] of kept) localStorage.setItem(key, value);
  await bootApp({ ready: 'app-shell' });
  await waitFor(() => expect(here()).toEqual(['bots', ['new-chat:'], 'new-chat:']));
  await waitFor(() => expect(box()).toHaveTextContent('Tidy the importer'));
});
