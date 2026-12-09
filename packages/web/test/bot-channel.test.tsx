import { useRef, useState } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { clearScopeMemory } from '../src/conversations/scope-memory.js';
import { LinkBehaviorContext } from '@gian/chat-ui';
import type { ChannelFocus } from '@gian/shared/bot-channel';
import { LocaleProvider } from '../src/i18n/index.js';
import { ChannelContext } from '../src/bots/channel/channel-context.js';
import { fixtureChannelAdapter, type FixtureAdapter } from '../src/bots/channel/fixture-adapter.js';
import { useBotChannel } from '../src/bots/channel/use-bot-channel.js';
import { BotChannel } from '../src/bots/channel/BotChannel.js';
import { BotThreadPane } from '../src/bots/channel/BotThreadPane.js';
import { BotBackgroundSection } from '../src/bots/channel/BotBackground.js';

// Thread drafts live per scope while the app runs: forget them between tests.
afterEach(() => clearScopeMemory());

const NOW = Date.UTC(2026, 11, 8, 9, 40);
const bot = { id: 'release-captain', name: 'Release captain', icon: 'rocket', color: 'plum' };

beforeAll(() => {
  Element.prototype.scrollIntoView ??= function scrollIntoView() {};
  globalThis.CSS ??= { escape: (value: string) => value } as typeof CSS;
  globalThis.requestAnimationFrame ??= ((callback: FrameRequestCallback) => setTimeout(() => callback(0), 0)) as typeof requestAnimationFrame;
});

function Harness({ adapter, focus }: { adapter: FixtureAdapter; focus?: ChannelFocus }) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [shown, setShown] = useState(true);
  const statusPanel = {
    shown, mode: 'side' as const,
    show: () => setShown(true), toggle: () => setShown(value => !value), dismiss: () => undefined,
  };
  const ctl = useBotChannel({ adapter, bot, statusPanel, scrollRef, copy: () => undefined, now: NOW });
  return (
    <LocaleProvider>
      <ChannelContext.Provider value={ctl.env}>
        <button type="button" onClick={ctl.toggleStatus}>pill</button>
        {focus && <button type="button" onClick={() => ctl.focus(focus)}>go</button>}
        <div ref={scrollRef}>
          {ctl.env && <BotChannel channel={ctl.channel} scrollRef={scrollRef} now={NOW} flashId={ctl.flashId} />}
        </div>
        {ctl.thread
          ? <BotThreadPane key={ctl.thread.rootId} rootId={ctl.thread.rootId} mode="side" now={NOW}
                           {...(ctl.thread.focusEntryId ? { focusEntryId: ctl.thread.focusEntryId } : {})}
                           onClose={ctl.closeThread} />
          : shown && <aside data-testid="status">Status<BotBackgroundSection adapter={adapter} now={NOW} /></aside>}
      </ChannelContext.Provider>
    </LocaleProvider>
  );
}

async function setup(focus?: ChannelFocus) {
  const adapter = fixtureChannelAdapter();
  const user = userEvent.setup();
  render(<Harness adapter={adapter} {...(focus ? { focus } : {})} />);
  await screen.findByTestId('bot-channel');
  return { adapter, user };
}

const row = (id: string) => screen.getByTestId(`row-${id}`);

describe('bot channel', () => {
  it('gives every root, both authors, an always-visible thread link', async () => {
    await setup();
    expect(within(row('morning')).getByTestId('thread-link-morning')).toHaveTextContent('3 replies');
    expect(within(row('request')).getByTestId('thread-link-request')).toHaveTextContent('1 reply');
    expect(within(row('empty-owner')).getByTestId('thread-link-empty-owner')).toHaveTextContent('Reply in thread');
    expect(within(row('window-question')).getByTestId('thread-link-window-question')).toBeInTheDocument();
    // A job card is its own door: no separate link under it.
    expect(within(row('checkout')).queryByTestId('thread-link-checkout')).toBeNull();
  });

  it('preserves the visible channel row when an earlier page is prepended', async () => {
    const adapter = fixtureChannelAdapter();
    const full = await adapter.channel({});
    const [older, ...latest] = full.items;
    vi.spyOn(adapter, 'channel').mockImplementation(async query => ({
      ...full, items: query?.cursor ? [older!] : latest, nextCursor: query?.cursor ? null : 'before',
    }));
    render(<Harness adapter={adapter} />);
    const channel = await screen.findByTestId('bot-channel');
    const scroller = channel.parentElement!;
    const anchor = row(latest[0]!.id);
    vi.spyOn(anchor, 'getBoundingClientRect').mockImplementation(() => ({
      top: screen.queryByTestId('row-' + older!.id) ? 460 : 60,
    } as DOMRect));
    await userEvent.click(within(channel).getByRole('button', { name: 'Show earlier messages' }));
    await screen.findByTestId('row-' + older!.id);
    expect(scroller.scrollTop).toBe(400);
  });

  it('shows the New divider at the first unread row, and terminal posts as read', async () => {
    await setup();
    const divider = screen.getByRole('separator', { name: 'New' });
    expect(divider.nextElementSibling).toBe(row('window-question'));
    expect(within(row('excerpt-electron')).getByText('Closed')).toBeInTheDocument();
    expect(within(row('excerpt-electron')).getByText(/doesn’t count as unread/)).toBeInTheDocument();
    expect(within(row('failed-owner')).getByText(/Not delivered: Codex stopped/)).toBeInTheDocument();
  });

  it('acknowledges a channel and its open thread when a hidden window becomes visible', async () => {
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    try {
      const { user, adapter } = await setup();
      await user.click(screen.getByTestId('thread-link-morning'));
      await within(await screen.findByTestId('thread-pane')).findByRole('textbox', { name: 'Reply…' });
      const scopes = () => adapter.writes.filter(write => write.op === 'read').map(write => write.args[0]);
      expect(scopes()).toEqual([]);
      visibility.mockReturnValue('visible');
      act(() => { document.dispatchEvent(new Event('visibilitychange')); });
      await waitFor(() => expect(scopes()).toEqual(expect.arrayContaining(['channel', 'morning'])));
    } finally {
      visibility.mockRestore();
    }
  });

  it('opens a job thread from its card, closes on Esc and brings Status and focus back', async () => {
    const { user } = await setup();
    expect(screen.getByTestId('status')).toBeInTheDocument();
    const open = screen.getByTestId('job-open-checkout');
    await user.click(open);
    const pane = await screen.findByTestId('thread-pane');
    expect(screen.queryByTestId('status')).toBeNull();
    await within(pane).findByText('Safari smoke passed.');
    expect(within(pane).getByTestId('job-card-checkout')).toBeInTheDocument();
    expect(within(pane).getByText('Here is the Safari comparison.')).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('thread-pane')).toBeNull();
    expect(screen.getByTestId('status')).toBeInTheDocument();
    await waitFor(() => expect(open).toHaveFocus());
  });

  it('opens a thread on the owner\'s own message from the labelled toolbar action', async () => {
    const { user } = await setup();
    await user.click(screen.getByTestId('toolbar-thread-request'));
    const pane = await screen.findByTestId('thread-pane');
    await within(pane).findByText('I added Safari to the smoke test.');
    expect(within(pane).getByRole('heading', { name: 'Thread' })).toBeInTheDocument();
  });

  it('opens the job question from the card chip at the question', async () => {
    const { user } = await setup();
    await user.click(screen.getByTestId('job-question-checkout'));
    const pane = await screen.findByTestId('thread-pane');
    const question = await within(pane).findByTestId('question-snapshot-question');
    await waitFor(() => expect(within(question).getByRole('button', { name: 'Accept' })).toHaveFocus());
  });

  it('replies in a thread and also sends to the channel as a linked post', async () => {
    const { adapter, user } = await setup();
    await user.click(screen.getByTestId('thread-link-morning'));
    const pane = await screen.findByTestId('thread-pane');
    const box = await within(pane).findByRole('textbox', { name: 'Reply…' });
    await user.type(box, 'Ship it after the signing check');
    await user.click(within(pane).getByRole('checkbox', { name: 'Also send to DM' }));
    await user.keyboard('{Enter}');
    await waitFor(() => expect(adapter.writes.some(write => write.op === 'reply')).toBe(true));
    const reply = adapter.writes.find(write => write.op === 'reply')!;
    expect(reply.args[0]).toBe('morning');
    expect(reply.args[1]).toMatchObject({ text: 'Ship it after the signing check', alsoSendToChannel: true });
    await within(pane).findByText('Ship it after the signing check');
    const channel = screen.getByTestId('bot-channel');
    await waitFor(() => expect(within(channel).getAllByText('Also sent from the thread').length).toBeGreaterThanOrEqual(2));
    expect(box).toHaveValue('');
  });

  it('toggles the viewer\'s reaction as a soft signal only', async () => {
    const { adapter, user } = await setup();
    const chip = within(row('request')).getByRole('button', { name: /^👍 2/ });
    expect(chip).toHaveAttribute('aria-pressed', 'true');
    await user.click(chip);
    await waitFor(() => expect(within(row('request')).getByRole('button', { name: /^👍 1/ })).toHaveAttribute('aria-pressed', 'false'));
    expect(adapter.writes.filter(write => write.op !== 'read')).toEqual([{ op: 'react', args: ['request', '👍', false] }]);
    // The bot's status reaction is not a button and carries no reaction.
    expect(within(row('request')).getByLabelText('Release captain picked this up').tagName).toBe('SPAN');
  });

  it('answers a channel question once, where it was asked', async () => {
    const { adapter, user } = await setup();
    await user.click(within(row('window-question')).getByRole('button', { name: 'Keep it' }));
    await within(row('window-question')).findByText('You chose “Keep it”');
    expect(adapter.writes.filter(write => write.op === 'answer')).toEqual([{ op: 'answer', args: ['ask-window', { optionId: 'ask-window/0' }] }]);
  });

  it('selects Status from the pill while a thread is open', async () => {
    const { user } = await setup();
    await user.click(screen.getByTestId('job-open-docs'));
    await screen.findByTestId('thread-pane');
    await user.click(screen.getByRole('button', { name: 'pill' }));
    expect(screen.queryByTestId('thread-pane')).toBeNull();
    expect(screen.getByTestId('status')).toBeInTheDocument();
  });

  it('takes a picked file by its path in the desktop app (never a copy)', async () => {
    (window as unknown as { gianDesktop: unknown }).gianDesktop = { files: { pathForFile: (file: File) => `/Users/me/Desktop/${file.name}` } };
    onTestFinished(() => { delete (window as { gianDesktop?: unknown }).gianDesktop; });
    const { user } = await setup();
    await user.click(screen.getByTestId('thread-link-morning'));
    const composer = await screen.findByTestId('thread-composer');
    const input = within(composer).getByTestId('thread-composer-file-input') as HTMLInputElement;
    await user.upload(input, new File(['release evidence'], 'checks.txt', { type: 'text/plain' }));
    const chip = (await within(composer).findByText('checks.txt')).closest('.imc-card');
    expect(chip).toHaveAttribute('title', '/Users/me/Desktop/checks.txt');
  });

  it('sends a thread reply with context_items and the composer document, not the legacy contextItems (U3)', async () => {
    const { adapter, user } = await setup();
    await user.click(screen.getByTestId('thread-link-morning'));
    const composer = await screen.findByTestId('thread-composer');
    const box = within(composer).getByRole('textbox');
    const long = Array.from({ length: 12 }, (_, i) => `log line ${i}`).join('\n');
    fireEvent.paste(box, { clipboardData: { items: [], getData: () => long } });
    await user.type(box, 'see the log');
    await user.click(within(composer).getByRole('checkbox'));
    await user.click(within(composer).getByRole('button', { name: 'Send reply' }));
    await waitFor(() => expect(adapter.writes.some(write => write.op === 'reply')).toBe(true));
    const [, body] = adapter.writes.find(write => write.op === 'reply')!.args as [string, Record<string, unknown>];
    expect(body).toMatchObject({ text: 'see the log', alsoSendToChannel: true,
      context_items: [{ type: 'pastedText', text: long, lineCount: 12 }],
      composer_document: { version: 1, segments: [{ type: 'text', text: 'see the log' }, expect.objectContaining({ referenceType: 'context' })] } });
    expect(body).not.toHaveProperty('contextItems');
  });

  it('keeps a message’s pastes and paths after a reload: from the row’s context_items (U4)', async () => {
    const adapter = fixtureChannelAdapter();
    const read = adapter.channel.bind(adapter);
    adapter.channel = async (...args) => {
      const page = await read(...args);
      const owner = page.items.find(item => item.id === 'empty-owner') as { context_items?: unknown } | undefined;
      if (owner) owner.context_items = [
        { type: 'pastedText', id: 'paste-1', text: 'error: signing failed\nat step 3', lineCount: 2, byteSize: 30 },
        { type: 'folder', id: 'dir-1', path: '/Users/me/acme/logs', name: 'logs' },
      ];
      return page;
    };
    render(<Harness adapter={adapter} />);
    const chips = await screen.findByTestId('sent-context-empty-owner');
    expect(within(chips).getByText('error: signing failed')).toBeInTheDocument();
    expect(within(chips).getByText('logs').closest('.imc-card')).toHaveAttribute('title', '/Users/me/acme/logs');
  });

  it('stores a 200 KB thread paste as a text attachment and shows it as a paste, in the composer and the row', async () => {
    const { adapter, user } = await setup();
    await user.click(screen.getByTestId('thread-link-morning'));
    const composer = await screen.findByTestId('thread-composer');
    const big = Array.from({ length: 5000 }, (_, i) => `frame ${i}: at verify (bundle.js:${i})`).join('\n');
    fireEvent.paste(within(composer).getByRole('textbox'), { clipboardData: { items: [], getData: () => big } });
    await waitFor(() => expect(composer.querySelector('.imc-paste [data-state="ready"]')).not.toBeNull());
    expect(composer.textContent).not.toMatch(/pasted-text-/);
    await user.click(within(composer).getByRole('button', { name: 'Send reply' }));
    await waitFor(() => expect(adapter.writes.some(write => write.op === 'reply')).toBe(true));
    const [, body] = adapter.writes.find(write => write.op === 'reply')!.args as [string, { items?: Array<{ type: string; path: string; mime: string }>; context_items?: unknown }];
    expect(body.items).toEqual([expect.objectContaining({ type: 'localFile', mime: 'text/plain', path: expect.stringMatching(/^upload-pasted-text-\d+\.txt$/) })]);
    expect(body.context_items).toBeUndefined();
  });

  it('a row’s stored paste reads as a paste after a reload, not as a file', async () => {
    const adapter = fixtureChannelAdapter();
    const read = adapter.channel.bind(adapter);
    adapter.channel = async (...args) => {
      const page = await read(...args);
      const owner = page.items.find(item => item.id === 'empty-owner') as { attachments?: unknown[] } | undefined;
      if (owner) owner.attachments = [{ ref: 'stored-1.txt', name: 'pasted-text-1765270000000.txt', kind: 'file' }];
      return page;
    };
    render(<Harness adapter={adapter} />);
    const chips = await screen.findByTestId('sent-context-empty-owner');
    expect(within(chips).getByText('Pasted text')).toBeInTheDocument();
    expect(screen.getByTestId('row-empty-owner').textContent).not.toMatch(/pasted-text-/);
  });

  it('resolves a message’s picture through the bot entry attachment route (U4)', async () => {
    const { httpChannelAdapter } = await import('../src/bots/channel/channel-adapter.js');
    expect(httpChannelAdapter('release captain', 'session-1').attachmentUrl('path-abc', 'entry 7'))
      .toBe('/api/pa/bots/release%20captain/entries/entry%207/attachments/path-abc');
  });

  it('opens the requested job thread from Status', async () => {
    const { user } = await setup({ kind: 'job', botId: bot.id, rootId: 'checkout' });
    await user.click(screen.getByRole('button', { name: 'go' }));
    expect(await within(await screen.findByTestId('thread-pane')).findByTestId('job-card-checkout')).toBeInTheDocument();
  });

  it('lets the owner follow a job update link without entering its thread', async () => {
    const adapter = fixtureChannelAdapter();
    const read = adapter.channel;
    adapter.channel = async query => {
      const page = await read(query);
      const job = page.items.find(item => item.kind === 'job');
      if (job) job.latestUpdate = 'Read [the report](https://example.test/report)';
      return page;
    };
    const openWebUrl = vi.fn();
    render(<LinkBehaviorContext.Provider value={{ openWebUrl }}>
      <Harness adapter={adapter} />
    </LinkBehaviorContext.Provider>);
    const link = await screen.findByRole('link', { name: 'the report' });
    const user = userEvent.setup();
    await user.click(link);
    expect(openWebUrl).toHaveBeenLastCalledWith('https://example.test/report', false);
    expect(screen.queryByTestId('thread-pane')).toBeNull();
    await user.keyboard('{Meta>}');
    await user.click(link);
    await user.keyboard('{/Meta}');
    expect(openWebUrl).toHaveBeenLastCalledWith('https://example.test/report', true);
    expect(link).toHaveAttribute('href', 'https://example.test/report');
    expect(screen.queryByTestId('thread-pane')).toBeNull();
  });

  it('focuses a job question chip from Status without opening the thread', async () => {
    const { user } = await setup({ kind: 'job_question', botId: bot.id, rootId: 'checkout', questionEntryId: 'snapshot-question' });
    await user.click(screen.getByRole('button', { name: 'go' }));
    await waitFor(() => expect(screen.getByTestId('job-question-checkout')).toHaveFocus());
    expect(screen.queryByTestId('thread-pane')).toBeNull();
  });

  it('focuses a channel question from Status', async () => {
    const { user } = await setup({ kind: 'channel_question', botId: bot.id, entryId: 'window-question' });
    await user.click(screen.getByRole('button', { name: 'go' }));
    await waitFor(() => expect(within(row('window-question')).getByRole('button', { name: 'Keep it' })).toHaveFocus());
    await waitFor(() => expect(row('window-question')).toHaveClass('flash'));
  });

  it('lists Background in Status with on-demand, labelled detail', async () => {
    const { user } = await setup();
    const status = screen.getByTestId('status');
    const memory = await within(status).findByTestId('background-background-0');
    expect(within(status).getByTestId('background-background-2').querySelector('button')).toBeNull();
    await user.click(within(memory).getByRole('button', { expanded: false }));
    await within(memory).findByText('Review yesterday’s release decisions and retain durable preferences.');
    expect(within(memory).getByText('Sent by the automation, not by you.')).toBeInTheDocument();
    // Nothing from Background posts in the channel.
    expect(within(screen.getByTestId('bot-channel')).queryByText('Review overnight notes')).toBeNull();
  });

  it('updates a job card in place when the Host advances it', async () => {
    const { adapter } = await setup();
    expect(within(screen.getByTestId('job-card-packaging')).getByText('Collecting artifacts.')).toBeInTheDocument();
    act(() => adapter.setScene('advanced'));
    await within(screen.getByTestId('job-card-packaging')).findByText('Artifacts collected. Signing in progress.');
    expect(screen.getAllByTestId('job-card-packaging')).toHaveLength(1);
  });
});
