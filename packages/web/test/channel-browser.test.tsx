/** Browse channels (v0.8.5): Enter in its search joins the first hit, never
 *  one of an older answer, and never "Create a channel instead". */
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { ChannelBrowserDialog } from '../src/bots/groups/ChannelBrowserDialog.js';
import { LocaleProvider } from '../src/i18n/index.js';

afterEach(() => { vi.unstubAllGlobals(); });

/** What is in the archive is a question of its own (slack-manage-channels.test.tsx). */
const search = (answer: (url: string) => Promise<Response>) => vi.fn((url: string) => (url.includes('/channels/search') ? answer(url) : Promise.resolve(Response.json({ conversations: [], total: 0 }))));
const searched = () => vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes('/channels/search')).length;

it('Enter takes what is shown for these words', async () => {
  const answers = new Map<string, () => void>();
  vi.stubGlobal('fetch', search(url => new Promise<Response>(done => {
    const words = decodeURIComponent(url.split('q=')[1]!);
    answers.set(words, () => done(Response.json({ channels: ['general', 'release'].filter(name => name.includes(words)).map(name => ({ conversation: { id: name, name }, joined: false })) })));
  })));
  const [onJoin, onCreate, onClose] = [vi.fn(), vi.fn(), vi.fn()];
  const user = userEvent.setup();
  render(<LocaleProvider locale="en"><ChannelBrowserDialog busy={false} onJoin={onJoin} onRestore={vi.fn()} onCreate={onCreate} onClose={onClose} /></LocaleProvider>);
  expect(screen.getByRole('searchbox')).toHaveFocus();
  await waitFor(() => expect(answers.has('')).toBe(true));
  await act(async () => answers.get('')!());
  await user.keyboard('{Enter}');
  await user.keyboard('rel{Enter}');
  // Still the answer for no words: "general" would be the first.
  expect(screen.getByRole('button', { name: /general/ })).toBeInTheDocument();
  await waitFor(() => expect(answers.has('rel')).toBe(true));
  await act(async () => answers.get('rel')!());
  expect([onJoin, onCreate, onClose].map(spy => spy.mock.calls.length)).toEqual([0, 0, 0]);
  await user.keyboard('{Enter}');
  expect(onJoin.mock.calls).toEqual([['release']]);
  expect(onCreate).not.toHaveBeenCalled();
});

it('says that there are none yet, and "No matching channels" only for words', async () => {
  let answer = () => {};
  vi.stubGlobal('fetch', search(() => new Promise<Response>(done => { answer = () => done(Response.json({ channels: [] })); })));
  const user = userEvent.setup();
  render(<LocaleProvider locale="en"><ChannelBrowserDialog busy={false} onJoin={vi.fn()} onRestore={vi.fn()} onCreate={vi.fn()} onClose={vi.fn()} /></LocaleProvider>);
  await waitFor(() => expect(searched()).toBe(1));
  // Nothing is said before the Host has answered.
  expect(screen.queryByText(/No (public|matching) channels/)).toBeNull();
  await act(async () => answer());
  expect(screen.getByText('No public channels yet.')).toBeInTheDocument();
  await user.keyboard('rel');
  await waitFor(() => expect(searched()).toBe(2));
  await act(async () => answer());
  expect(await screen.findByText('No matching channels')).toBeInTheDocument();
});
