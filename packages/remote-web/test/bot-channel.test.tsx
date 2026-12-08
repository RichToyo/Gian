import { describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { channelScene, threadScenes } from '@gian/shared/bot-channel-fixtures';
import { botChannelResultSchema, botThreadResultSchema } from '@gian/remote-protocol';
import { renderApp } from './render-app.js';
import { FIXTURE_SCENARIOS } from '../src/scenarios.js';
import { createFixtureChannelAdapter, fixtureUuid } from '../src/controller/channel-fixture.js';
import { layoutChannelRows, type RemoteChannelRow } from '../src/controller/channel.js';

import * as fixtures from '../src/controller/channel-fixture.js';

const id = fixtureUuid;
const channel = () => screen.findByTestId('bot-channel');

describe('channel capability gate', () => {
  it('a Host without wire.bot_channel_v1 keeps the flat IM chat', async () => {
    for (const name of ['bots', 'bots-manage']) {
      const { unmount } = renderApp({ scenario: FIXTURE_SCENARIOS[name]!, viewport: 'wide' });
      expect(document.querySelector('.rw-bot-chat')).not.toBeNull();
      expect(screen.queryByTestId('bot-channel')).toBeNull();
      expect(screen.getAllByTestId('event-line').length).toBeGreaterThan(0);
      unmount();
    }
  });

  it('a Host with the channel shows it instead of the transcript, without background lines', async () => {
    renderApp({ scenario: FIXTURE_SCENARIOS['bots-channel']!, viewport: 'wide' });
    const log = await channel();
    expect(log).toHaveAttribute('role', 'log');
    expect(document.querySelector('.rw-bot-chat')).toBeNull();
    expect(screen.queryAllByTestId('event-line')).toEqual([]);
    expect(within(log).getByText('Checkout is green. Two items need a decision before 2.4.1.')).toBeInTheDocument();
    // The existing channel composer stays.
    expect(screen.getByRole('textbox', { name: 'Message Release bot…' })).toBeInTheDocument();
  });
});

describe('fixture adapter', () => {
  it('maps every shared scene into the Remote DTOs', async () => {
    for (const scene of ['release', 'completed', 'long', 'empty'] as const) {
      const adapter = createFixtureChannelAdapter(scene);
      const page = await adapter.channel('bot-release');
      botChannelResultSchema.parse(page);
      if (scene === 'release' || scene === 'completed') {
        for (const root of Object.values(threadScenes)) botThreadResultSchema.parse(await adapter.thread('bot-release', id(root.root.id)));
      }
    }
    const page = await createFixtureChannelAdapter().channel('bot-release');
    expect(page.items.map(item => item.id)).toEqual(channelScene.items.map(item => id(item.id)));
    expect(JSON.stringify(page)).not.toMatch(/worker-safari|reactions|receipt/);
  });

  it('lays out day separators and groups one speaker within five minutes', () => {
    const at = Date.UTC(2026, 11, 8, 9);
    const row = (n: number, author: 'owner' | 'bot', minutes: number): RemoteChannelRow => ({ id: id(`r${n}`), seq: n, created_at: at + minutes * 60_000,
      text: 't', kind: 'message', author, reply_count: 0, new_count: 0, question_count: 0 });
    const layout = layoutChannelRows([row(1, 'bot', 0), row(2, 'bot', 3), row(3, 'bot', 10), row(4, 'owner', 11), row(5, 'owner', 60 * 24)]);
    expect(layout.map(item => (item.type === 'day' ? 'day' : item.continued ? 'cont' : 'head')))
      .toEqual(['day', 'head', 'cont', 'head', 'head', 'day', 'head']);
  });
});

describe('channel rows', () => {
  it('shows job cards, muted finished excerpts linking to their thread, and thread links', async () => {
    renderApp({ scenario: FIXTURE_SCENARIOS['bots-channel']!, viewport: 'wide' });
    await channel();
    const card = screen.getByTestId(`job-card-${id('checkout')}`);
    expect(card).toHaveTextContent('Validate checkout');
    expect(card).toHaveTextContent('Needs you');
    expect(card).toHaveTextContent('Step 2 of 3 · Compare snapshots');
    expect(card).toHaveTextContent('11 replies');
    expect(card).toHaveTextContent('9 new');
    const excerpt = screen.getByTestId(`row-${id('excerpt-docs')}`);
    expect(excerpt).toHaveClass('fin');
    expect(excerpt).toHaveTextContent('FinishedPublish release notes· posted from its thread');
    expect(screen.getByTestId(`thread-link-${id('morning')}`)).toHaveTextContent('3 replies');
    expect(screen.getByTestId(`thread-link-${id('empty-owner')}`)).toHaveTextContent('Reply in thread');
  });

  it('opens a file in a job update through the session file viewer without opening its thread', async () => {
    const adapter = createFixtureChannelAdapter();
    const channelRead = adapter.channel;
    adapter.channel = async (...args) => {
      const page = await channelRead(...args);
      const card = page.items.find(row => row.kind === 'job');
      if (card) card.text = 'Review [the file](./release.md)';
      return page;
    };
    const fixture = vi.spyOn(fixtures, 'createFixtureChannelAdapter').mockReturnValue(adapter);
    try {
      const { controller } = renderApp({ scenario: FIXTURE_SCENARIOS['bots-channel']!, viewport: 'wide' });
      await userEvent.click(await screen.findByRole('link', { name: 'the file' }));
      expect(controller.state.fileViewer?.handle.id).toBe('./release.md');
      expect(screen.queryByTestId('channel-thread')).toBeNull();
    } finally {
      fixture.mockRestore();
    }
  });

  it('answers a channel question with bots.answer at its origin; its ask leaves the composer area', async () => {
    const user = userEvent.setup();
    const { controller } = renderApp({ scenario: FIXTURE_SCENARIOS['bots-channel']!, viewport: 'wide' });
    await channel();
    const asks = screen.getByTestId('rw-bot-asks');
    expect(asks).not.toHaveTextContent('Keep the current release window?');
    expect(asks).toHaveTextContent('Accept the Safari header change?');
    const question = screen.getByTestId(`question-${id('window-question')}`);
    await user.click(within(question).getByRole('button', { name: 'Keep it' }));
    expect(controller.state.bots?.answering[id('ask-window')]?.phase).toBe('pending');
    controller.test.resolveNext();
    expect(question).toHaveTextContent('You answered “Keep it”');
  });
});

describe('threads', () => {
  it('opens from "N replies" in the pane, closes with Escape and returns focus', async () => {
    const user = userEvent.setup();
    renderApp({ scenario: FIXTURE_SCENARIOS['bots-channel']!, viewport: 'wide' });
    await channel();
    const link = screen.getByTestId(`thread-link-${id('morning')}`);
    await user.click(link);
    const thread = await screen.findByTestId('channel-thread');
    expect(thread).not.toHaveClass('full');
    expect(await within(thread).findByText('Safari on macOS.')).toBeInTheDocument();
    expect(within(thread).getByRole('heading', { name: 'Thread' })).toHaveFocus();
    // An approval without an ask is answered with the request, not here.
    const approval = within(thread).getByTestId(`question-${id('signing-approval')}`);
    expect(within(approval).queryByRole('button', { name: 'Allow' })).toBeNull();
    expect(approval).toHaveTextContent('Answer this request in Gian on the Mac.');
    expect(thread).toHaveTextContent('Reply in threads from Gian on the Mac.');
    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('channel-thread')).toBeNull();
    await waitFor(() => expect(link).toHaveFocus());
  });

  it('opens a job thread from its card and at the question from the question chip', async () => {
    const user = userEvent.setup();
    renderApp({ scenario: FIXTURE_SCENARIOS['bots-channel']!, viewport: 'wide' });
    await channel();
    await user.click(screen.getByTestId(`job-question-${id('checkout')}`));
    const thread = await screen.findByTestId('channel-thread');
    await within(thread).findByText('Here is the Safari comparison.');
    expect(within(thread).getByTestId(`row-${id('snapshot-question')}`)).toHaveClass('flash');
    expect(within(thread).getByText('Claude · Snapshot comparison started.')).toBeInTheDocument();
    // The root card shows without its footer.
    expect(within(thread).queryByTestId(`job-open-${id('checkout')}`)).toBeNull();
  });

  it('a finished excerpt opens its thread at the result', async () => {
    const user = userEvent.setup();
    renderApp({ scenario: FIXTURE_SCENARIOS['bots-channel']!, viewport: 'wide' });
    await channel();
    await user.click(within(screen.getByTestId(`row-${id('excerpt-docs')}`)).getByRole('button', { name: 'Publish release notes' }));
    const thread = await screen.findByTestId('channel-thread');
    expect(await within(thread).findByTestId(`row-${id('result-docs')}`)).toHaveClass('fin');
  });

  it('opens full-screen on phones and goes back to the channel', async () => {
    const user = userEvent.setup();
    renderApp({ scenario: FIXTURE_SCENARIOS['bots-channel']!, viewport: 'narrow' });
    await channel();
    await user.click(screen.getByTestId(`job-open-${id('checkout')}`));
    const thread = await screen.findByTestId('channel-thread');
    expect(thread).toHaveClass('full');
    await user.click(within(thread).getByRole('button', { name: 'Back to the channel' }));
    expect(screen.queryByTestId('channel-thread')).toBeNull();
  });
});

describe('paging', () => {
  it('loads earlier messages page by page', async () => {
    const user = userEvent.setup();
    renderApp({ scenario: FIXTURE_SCENARIOS['bots-channel-long']!, viewport: 'wide' });
    const log = await channel();
    await waitFor(() => expect(log.querySelectorAll('[data-kind="message"]')).toHaveLength(50));
    await user.click(screen.getByRole('button', { name: 'Show earlier messages' }));
    await waitFor(() => expect(log.querySelectorAll('[data-kind="message"]')).toHaveLength(100));
    await user.click(screen.getByRole('button', { name: 'Show earlier messages' }));
    await waitFor(() => expect(log.querySelectorAll('[data-kind="message"]')).toHaveLength(150));
    expect(screen.queryByRole('button', { name: 'Show earlier messages' })).toBeNull();
  });

  it('an empty channel says where it starts', async () => {
    renderApp({ scenario: FIXTURE_SCENARIOS['bots-channel-empty']!, viewport: 'narrow' });
    expect(await screen.findByText('This is the start of your channel with Release bot.')).toBeInTheDocument();
  });
});
