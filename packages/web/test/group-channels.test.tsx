/**
 * 0.7.7 channels in the 0.7.6 conversation views (bots/groups/): the group
 * slots stay inert on a Host without groups; with them, Create channel,
 * Members (local and opted-in remote bots, per-device visibility), the @
 * picker into the draft's mentions, no-@ hint chips, delivery states, the
 * remote author's Gian, "History truncated", the exchange-cap pause,
 * Cancel / Reassign and the Settings › Chat cap. The Host is a fetch stub.
 */
import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../src/i18n/index.js';
import { ConversationStore } from '../src/conversations/conversation-store.js';
import { ConversationView, type RightPane } from '../src/conversations/ConversationView.js';
import { fixtureConversations, fixtureRooms, type FixtureConversations, type Scene } from '../src/conversations/fixture-conversations.js';
import { clearScopeMemory, sentMentions } from '../src/conversations/scope-memory.js';
import { Slot, useGroupSlots } from '../src/conversations/group-slots.js';
import type { ConversationOwnerSend } from '../src/conversations/shared-types.js';
import { GroupSlotsProvider, type GroupRuntime } from '../src/bots/groups/GroupSlotsProvider.js';
import { useGroupHints } from '../src/bots/groups/useGroupHints.js';
import { BotExchangeCapSetting } from '../src/bots/groups/GroupSettings.js';
import { exchangePause, hintMessageIds } from '../src/bots/groups/group-model.js';
import type { BotView } from '../src/bots/bots-client.js';
import { backspace, clearInlineComposer, press, typeInlineComposer } from './inline-composer-test-utils.js';
import { choose, optionsOf } from './select.js';
import { loadEmojiPicker } from '../src/im-composer/emoji.js';

beforeAll(() => loadEmojiPicker());

type Call = { method: string; path: string; body: unknown };
type Handler = (call: Call) => unknown;

/** The Host's group routes; a handler's `undefined` is a 404. */
function stubHost(handler: Handler) {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    const method = init.method ?? 'GET';
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : init.body ?? null;
    const call = { method, path: url, body };
    calls.push(call);
    const result = handler(call);
    return result === undefined
      ? new Response(JSON.stringify({ error: 'Not found' }), { status: 404 })
      : new Response(JSON.stringify(result), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }));
  return calls;
}

const bot = (id: string, name: string) => ({ id, name, icon: 'bot', color: 'blue' }) as unknown as BotView;
const LOCAL_BOTS = [bot('inbox', 'Inbox'), bot('review', 'Review'), bot('writer', 'Writer')];
const position = { channelId: 'build', epoch: 'epoch-1', revision: 4 };
const remoteBot = (over: Record<string, unknown> = {}) => ({
  memberId: null, environmentId: 'env-studio', environmentName: 'Studio', remoteBotId: 'scout', name: 'Scout',
  icon: 'bot', color: 'green', connected: true, allowExternalChannels: true, status: 'idle', ...over,
});

/** Routes most tests share. */
const baseHost: Handler = ({ method, path, body }) => {
  if (method === 'GET' && path === '/api/remote/settings') return { devices: [] };
  if (method === 'GET' && path === '/api/pa/remote-bots') return { items: [] };
  if (method === 'POST' && path === '/api/pa/channels/build/hints/query') return { ...position, rootId: (body as { rootId: string | null }).rootId, hints: [] };
  return undefined;
};

const sends = (adapter: FixtureConversations) =>
  adapter.writes.filter(write => write.op === 'send').map(write => write.input as ConversationOwnerSend);

async function setup({ scenes = fixtureRooms(), pane = null as RightPane, groups = true, openChannel = vi.fn() } = {}) {
  const adapter = fixtureConversations(scenes);
  const store = new ConversationStore(adapter);
  await act(async () => { await store.loadDirectory(); });
  const runtime: GroupRuntime = { store, bots: LOCAL_BOTS, openChannel };
  const probe = groups ? async () => ({ botExchangeCap: 3 }) : async () => { throw new Error('404'); };
  function View() {
    const [shown, setShown] = useState<RightPane>(pane);
    return <ConversationView store={store} channelId="build" bots={new Map()} pane={shown} onPane={setShown} onOpenWorker={() => undefined} />;
  }
  render(<LocaleProvider><GroupSlotsProvider runtime={runtime} probe={probe}><CreateHere /><View /></GroupSlotsProvider></LocaleProvider>);
  await screen.findByTestId('timeline');
  return { adapter, store, openChannel, user: userEvent.setup() };
}

/** The Channels header's slot, as the sidebar renders it. */
function CreateHere() {
  const slots = useGroupSlots();
  return <Slot component={slots.channelCreate} />;
}

/** The Build scene with `edit` applied to its pages. */
function scenesWith(edit: (build: Scene) => void): Scene[] {
  const scenes = fixtureRooms();
  edit(scenes[0]!);
  return scenes;
}

beforeEach(() => { clearScopeMemory(); });
afterEach(() => { vi.unstubAllGlobals(); });

describe('a Host without groups', () => {
  it('keeps every group control inert: no +, no Members editing', async () => {
    const calls = stubHost(baseHost);
    const { user } = await setup({ groups: false });
    expect(screen.queryByTestId('channel-create')).toBeNull();
    // v0.8.4 WS-B2: the one Members pill still lists who is here, read-only.
    await user.click(screen.getByTestId('members-toggle'));
    const panel = screen.getByTestId('members-popover');
    expect(within(panel).getByTestId('member-inbox')).toBeInTheDocument();
    expect(within(panel).queryByTestId('member-remove-inbox')).toBeNull();
    expect(within(panel).queryByTestId(/^member-add-/)).toBeNull();
    expect(within(panel).getByTestId('members-read-only')).toBeInTheDocument();
    expect(calls.filter(call => call.path.includes('/hints/'))).toEqual([]);
  });
});

describe('Create channel', () => {
  it('links unlinked remote bots first and creates the channel atomically with all chosen bots, then opens it', async () => {
    const calls = stubHost(call => {
      if (call.method === 'GET' && call.path === '/api/pa/remote-bots') {
        return { items: [remoteBot(), remoteBot({ remoteBotId: 'quiet', name: 'Quiet', allowExternalChannels: false })] };
      }
      if (call.method === 'POST' && call.path === '/api/pa/channels') return { channelId: 'c9', epoch: 'e9', revision: 1 };
      if (call.method === 'POST' && call.path === '/api/pa/remote-bots/link') return { memberId: 'rm-1', bot: remoteBot({ memberId: 'rm-1' }) };
      return baseHost(call);
    });
    const { user, openChannel } = await setup();
    await user.click(screen.getByTestId('channel-create'));
    expect(await screen.findByTestId('channel-browser-results')).toBeInTheDocument();
    expect(screen.queryByTestId('channel-create-form')).toBeNull();
    const createButton = screen.getByTestId('channel-browse-create');
    expect(createButton).toHaveTextContent('Create channel');
    await user.click(createButton);
    const form = await screen.findByTestId('channel-create-form');
    await user.type(within(form).getByRole('textbox', { name: 'Name' }), '#launch');
    await waitFor(() => expect(within(form).getByText('Scout')).toBeInTheDocument());
    // Only opted-in remote bots are offered, with their Gian.
    expect(within(form).queryByText('Quiet')).toBeNull();
    expect(within(screen.getByTestId('channel-create-bot-remote:env-studio:scout')).getByText('Studio')).toBeInTheDocument();
    await user.click(within(screen.getByTestId('channel-create-bot-inbox')).getByRole('checkbox'));
    await user.click(within(screen.getByTestId('channel-create-bot-remote:env-studio:scout')).getByRole('checkbox'));
    await user.click(screen.getByTestId('channel-create-submit'));
    await waitFor(() => expect(openChannel).toHaveBeenCalledWith('c9'));
    const writes = calls.filter(call => call.method !== 'GET' && !call.path.includes('/hints/'));
    expect(writes.map(call => `${call.method} ${call.path}`)).toEqual([
      'POST /api/pa/remote-bots/link',
      'POST /api/pa/channels',
    ]);
    expect(writes[0]!.body).toEqual({ environmentId: 'env-studio', remoteBotId: 'scout' });
    expect(writes[1]!.body).toMatchObject({ title: 'launch', memberIds: ['inbox', 'rm-1'] });
    expect(screen.queryByTestId('channel-create-form')).toBeNull();
  });
});

describe('Members', () => {
  it('lists the members, adds and removes bots at the channel epoch, and sets a paired device’s visibility', async () => {
    const calls = stubHost(call => {
      if (call.method === 'GET' && call.path === '/api/remote/settings') {
        return { devices: [{ id: 'd1', name: 'Test iPhone', platform: 'iPhone', revoke_status: 'active' }, { id: 'd2', name: 'Old', revoke_status: 'revoked' }] };
      }
      if (call.method === 'GET' && call.path === '/api/pa/channels/build/devices/d1') return { ...position, deviceId: 'd1', visible: false };
      if (call.method === 'PUT' && call.path === '/api/pa/channels/build/devices/d1') return { ...position, deviceId: 'd1', visible: true };
      if (call.method === 'PUT' && call.path.startsWith('/api/pa/channels/build/members/')) {
        const input = call.body as { botId: string; action: string };
        return { ...position, botId: input.botId, generation: 2, active: input.action === 'add' };
      }
      return baseHost(call);
    });
    const { user } = await setup();
    await user.click(screen.getByTestId('members-toggle'));
    const pop = screen.getByTestId('members-popover');
    expect(within(pop).getByTestId('member-inbox')).toHaveTextContent('Inbox');
    expect(within(pop).getByTestId('member-review')).toHaveTextContent('Review');
    await user.click(within(pop).getByTestId('member-remove-review'));
    await waitFor(() => expect(calls.some(call => call.method === 'PUT' && call.path === '/api/pa/channels/build/members/review')).toBe(true));
    expect(calls.find(call => call.path === '/api/pa/channels/build/members/review')!.body).toMatchObject({ channelId: 'build', epoch: 'epoch-1', action: 'remove' });
    // A bot of this Gian not in the channel yet.
    await waitFor(() => expect(within(pop).getByTestId('members-add')).toBeEnabled());
    await user.click(within(pop).getByTestId('members-add'));
    await user.click(within(pop).getByRole('checkbox', { name: 'Writer' }));
    await user.click(within(pop).getByTestId('members-pick-submit'));
    await waitFor(() => expect(calls.find(call => call.path === '/api/pa/channels/build/members/writer')?.body).toMatchObject({ action: 'add' }));
    // Paired devices: revoked ones are not listed; a channel starts hidden.
    const visible = await within(pop).findByTestId('device-visible-d1');
    await waitFor(() => expect(visible).toBeEnabled());
    expect(visible).not.toBeChecked();
    expect(within(pop).queryByTestId('device-visible-d2')).toBeNull();
    await user.click(visible);
    await waitFor(() => expect(visible).toBeChecked());
    expect(calls.find(call => call.method === 'PUT' && call.path === '/api/pa/channels/build/devices/d1')!.body).toMatchObject({ visible: true, epoch: 'epoch-1' });
    // Escape closes it, and focus goes back to the Members pill.
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(screen.queryByTestId('members-popover')).toBeNull();
    expect(screen.getByTestId('members-toggle')).toHaveFocus();
  });
});

describe('@ mentions', () => {
  const at = (form: HTMLElement) => within(form).getByRole('button', { name: 'Mention a bot' });
  const option = (id: string) => screen.queryByTestId(`mention-option-${id}`);

  it('a pick writes @Name into the draft and the send carries its member ID', async () => {
    stubHost(baseHost);
    const { adapter, user } = await setup();
    const form = screen.getByTestId('main-composer');
    await user.click(at(form));
    await user.click(option('review')!);
    const box = within(form).getByRole('textbox');
    expect(box.textContent).toBe('@Review ');
    // v0.8.4: the @Name in the words is the only sign of the pick; no "@Review ×" chip beside @.
    expect(within(form).queryByTestId('mention-chip-review')).toBeNull();
    typeInlineComposer(box, 'take a look');
    await user.click(within(form).getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(sends(adapter)).toHaveLength(1));
    expect(sends(adapter)[0]).toMatchObject({ action: 'post', text: '@Review take a look', mentionedBotIds: ['review'] });
    // The draft is empty again, picks included.
    typeInlineComposer(box, '@Review by hand');
    await user.click(within(form).getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(sends(adapter)).toHaveLength(2));
    expect(sends(adapter)[1]).toMatchObject({ text: '@Review by hand', mentionedBotIds: [] });
  });

  it('a pick whose @Name was deleted from the text is not sent; picking somebody twice sends the ID once', async () => {
    stubHost(baseHost);
    const { adapter, user } = await setup();
    const form = screen.getByTestId('main-composer');
    const box = within(form).getByRole('textbox');
    for (const id of ['inbox', 'review', 'inbox']) {
      await user.click(at(form));
      await user.click(option(id)!);
    }
    expect(box.textContent).toBe('@Inbox @Review @Inbox ');
    // Deleting "@Review" from the words takes that mention back.
    backspace(box, '@Review @Inbox '.length);
    typeInlineComposer(box, 'only');
    await user.click(within(form).getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(sends(adapter)).toHaveLength(1));
    expect(sends(adapter)[0]).toMatchObject({ text: '@Inbox only', mentionedBotIds: ['inbox'] });
  });

  it('a draft with every @Name deleted sends no mention IDs', async () => {
    stubHost(baseHost);
    const { adapter, user } = await setup();
    const form = screen.getByTestId('main-composer');
    await user.click(at(form));
    await user.click(option('inbox')!);
    const box = within(form).getByRole('textbox');
    clearInlineComposer(box);
    typeInlineComposer(box, 'no one in particular');
    await user.click(within(form).getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(sends(adapter)).toHaveLength(1));
    expect(sends(adapter)[0]!.mentionedBotIds).toEqual([]);
  });

  it('sentMentions keeps only picks still named in the text', () => {
    const names: Record<string, string> = { a: 'Ann', b: 'Bo' };
    expect(sentMentions('@Ann hi', ['a', 'b'], id => names[id] ?? null)).toEqual(['a']);
    expect(sentMentions('hi', ['a'], id => names[id] ?? null)).toEqual([]);
  });

  it('works in the thread composer too', async () => {
    stubHost(baseHost);
    const { adapter, user } = await setup({ pane: { kind: 'thread', rootId: 'question' } });
    const form = await screen.findByTestId('thread-composer');
    await user.click(at(form));
    await user.click(option('inbox')!);
    typeInlineComposer(within(form).getByRole('textbox'), 'please');
    await user.click(within(form).getByRole('button', { name: 'Send reply' }));
    await waitFor(() => expect(sends(adapter)).toHaveLength(1));
    expect(sends(adapter)[0]).toMatchObject({ action: 'reply', rootId: 'question', mentionedBotIds: ['inbox'] });
  });

  it('the arrows choose between two members of one name, and Enter sends the ID of the one chosen', async () => {
    stubHost(baseHost);
    const { adapter } = await setup({ scenes: scenesWith(build => {
      build.directory.items[0]!.members = [
        { kind: 'owner', id: 'owner', name: 'Owner' },
        { kind: 'bot', id: 'alpha', name: 'Inbox' },
        { kind: 'bot', id: 'beta', name: 'Inbox' },
      ];
    }) });
    const box = within(screen.getByTestId('main-composer')).getByRole('textbox');
    typeInlineComposer(box, '@Inbox');
    expect(option('alpha')).toHaveAttribute('aria-selected', 'true');
    act(() => press(box, 'ArrowDown'));
    expect(option('beta')).toHaveAttribute('aria-selected', 'true');
    expect(box).toHaveAttribute('aria-activedescendant', option('beta')!.id);
    act(() => press(box, 'Enter'));
    expect(box.textContent).toBe('@Inbox ');
    expect(sends(adapter)).toEqual([]);
    act(() => press(box, 'Enter'));
    await waitFor(() => expect(sends(adapter)).toHaveLength(1));
    expect(sends(adapter)[0]).toMatchObject({ text: '@Inbox', mentionedBotIds: ['beta'] });
  });
});

describe('no-@ hints', () => {
  it('shows "Send to @Bot" under an owner message, sends through the hint, and × dismisses them for the scope', async () => {
    let dismissed = false;
    const calls = stubHost(call => {
      if (call.method === 'POST' && call.path === '/api/pa/channels/build/hints/query') {
        const request = call.body as { rootId: string | null; messageIds: string[] };
        const hints = request.rootId === null && request.messageIds.includes('question')
          ? [{ channelId: 'build', epoch: 'epoch-1', rootId: null, dismissed, lastShownAt: null, messageId: 'question', candidateBotIds: ['inbox', 'review'] }]
          : [];
        return { ...position, rootId: request.rootId, hints };
      }
      if (call.path === '/api/pa/channels/build/hints/select') return { ...position, messageId: 'question', botId: 'inbox', dispatchId: 'dp1' };
      if (call.path === '/api/pa/channels/build/hints/dismiss') { dismissed = true; return { channelId: 'build', epoch: 'epoch-1', rootId: null, dismissed: true }; }
      return baseHost(call);
    });
    const { user } = await setup();
    const hint = await screen.findByTestId('hint-question');
    expect(within(hint).getAllByRole('button').map(button => button.textContent || button.getAttribute('aria-label'))).toEqual(['Send to @Inbox', 'Send to @Review', 'Hide suggestions here']);
    await user.click(within(hint).getByTestId('hint-send-inbox'));
    await waitFor(() => expect(calls.find(call => call.path.endsWith('/hints/select'))?.body).toMatchObject({ messageId: 'question', botId: 'inbox', rootId: null, epoch: 'epoch-1' }));
    await user.click(await screen.findByTestId('hint-dismiss'));
    await waitFor(() => expect(screen.queryByTestId('hint-question')).toBeNull());
    expect(calls.find(call => call.path.endsWith('/hints/dismiss'))?.body).toEqual({ channelId: 'build', epoch: 'epoch-1', rootId: null });
  });

  it('asks about owner messages without an @ only', () => {
    const owner = { kind: 'owner', id: 'o', name: 'You' } as const;
    const rows = [
      { id: 'a', author: owner, mentionedBotIds: [] },
      { id: 'b', author: owner, mentionedBotIds: ['x'] },
      { id: 'c', author: { kind: 'bot', id: 'x', name: 'X' }, mentionedBotIds: [] },
    ] as unknown as Parameters<typeof hintMessageIds>[0];
    expect(hintMessageIds(rows)).toEqual(['a']);
  });

  it('ignores a hint read that finishes after revocation', async () => {
    let complete!: (value: unknown) => void;
    const load = vi.fn(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    const q = { channelId: 'p', epoch: 'e', revision: 2, rootId: null };
    const hook = renderHook(({ allowed }) => useGroupHints(allowed ? q : null, ['msg'], load), {
      initialProps: { allowed: true },
    });
    hook.rerender({ allowed: false });
    await act(async () =>
      complete({
        ...q,
        hints: [
          {
            channelId: 'p',
            epoch: 'e',
            rootId: null,
            messageId: 'msg',
            dismissed: false,
            lastShownAt: 1,
            candidateBotIds: ['one'],
          },
        ],
      }),
    );
    expect(hook.result.current.hints).toEqual([]);
    expect(hook.result.current.error).toBeNull();
  });
});

describe('channel rows', () => {
  it('shows deliveries still on their way or in trouble, a remote author’s Gian, and "History truncated"', async () => {
    stubHost(baseHost);
    await setup({ scenes: scenesWith(build => {
      const history = build.history as unknown as { historyTruncated?: boolean; items: Array<Record<string, unknown>> };
      history.historyTruncated = true;
      history.items[0]!.deliveries = [
        { botId: 'inbox', state: 'queued', queuePosition: 2 },
        { botId: 'review', state: 'offline', error: 'Studio is offline' },
        { botId: 'inbox', state: 'done' },
      ];
      history.items[1]!.author = { kind: 'bot', id: 'review', name: 'Review',
        remote: { environmentId: 'env-studio', environmentName: 'Studio', remoteBotId: 'scout', connected: true } };
    }) });
    const chips = screen.getByTestId('deliveries-question');
    expect([...chips.querySelectorAll('.cv-delivery')].map(chip => chip.textContent)).toEqual(['Inbox · Queued (#2)', 'Review · Offline']);
    expect(screen.getByTestId('remote-author-public')).toHaveTextContent('@ Studio');
    expect(screen.getByTestId('history-truncated')).toHaveTextContent('History truncated');
  });
});

describe('the exchange cap', () => {
  const owner = { kind: 'owner', id: 'o', name: 'You' };
  const row = (author: string, mentions: string[]) => ({ author: author === 'o' ? owner : { kind: 'bot', id: author, name: author }, mentionedBotIds: mentions });
  const rows = (list: ReturnType<typeof row>[]) => list as unknown as Parameters<typeof exchangePause>[0];

  it('pauses once bots woke each other cap times since the owner last spoke', () => {
    expect(exchangePause(rows([row('o', ['a']), row('a', ['b']), row('b', ['a'])]), 3)).toEqual({ paused: false, exchanges: 2 });
    expect(exchangePause(rows([row('o', ['a']), row('a', ['b']), row('b', ['a']), row('a', ['b'])]), 3)).toEqual({ paused: true, exchanges: 3 });
    // The owner's message resets it; a bot naming itself is no exchange.
    expect(exchangePause(rows([row('a', ['b']), row('b', ['a']), row('a', ['b']), row('o', []), row('a', ['a'])]), 3)).toEqual({ paused: false, exchanges: 0 });
  });

  it('shows the pause banner in the thread', async () => {
    stubHost(baseHost);
    await setup({ pane: { kind: 'thread', rootId: 'question' }, scenes: scenesWith(build => {
      const thread = build.thread as unknown as { items: Array<Record<string, unknown>> };
      thread.items[0]!.mentionedBotIds = ['review'];
      thread.items[1]!.mentionedBotIds = ['inbox'];
      thread.items.push({ ...thread.items[0]!, id: 'again', seq: 99, mentionedBotIds: ['review'] });
    }) });
    expect(await screen.findByTestId('exchange-pause')).toHaveTextContent('Bots paused after 3 exchanges with each other');
  });
});

describe('Tasks', () => {
  it('cancels or reassigns a channel task whose origin is gone', async () => {
    const calls = stubHost(call => {
      if (call.path === '/api/pa/group-tasks/task/resolutions') return { taskId: 'task', assignmentId: 'assignment', resolutionId: 'r1' };
      return baseHost(call);
    });
    const { user } = await setup({ pane: { kind: 'tasks' }, scenes: scenesWith(build => {
      (build.task as unknown as { ownerResolution: string }).ownerResolution = 'cancel_or_reassign';
    }) });
    const resolve = await screen.findByTestId('task-resolve-task');
    choose(within(resolve).getByTestId('task-reassign-task'), 'review');
    await waitFor(() => expect(calls.filter(call => call.path.endsWith('/resolutions'))).toHaveLength(1));
    expect(calls[calls.length - 1]!.body).toMatchObject({ action: 'reassign', taskId: 'task', assignmentId: 'assignment', toBotId: 'review' });
    await user.click(within(resolve).getByTestId('task-cancel-task'));
    await waitFor(() => expect(calls.filter(call => call.path.endsWith('/resolutions'))).toHaveLength(2));
    expect(calls.filter(call => call.path.endsWith('/resolutions'))[1]!.body).toMatchObject({ action: 'cancel', assignmentId: 'assignment' });
  });
});

describe('Settings › Chat', () => {
  it('reads and saves the bot-to-bot exchange cap; hidden on a Host without channels', async () => {
    const save = vi.fn(async (input: { botExchangeCap: number }) => ({ botExchangeCap: input.botExchangeCap }));
    const user = userEvent.setup();
    const { unmount } = render(<LocaleProvider><dl><BotExchangeCapSetting read={async () => ({ botExchangeCap: 3 })} save={save} /></dl></LocaleProvider>);
    const select = await screen.findByTestId('settings-bot-exchange-cap');
    expect(select).toHaveValue('3');
    expect(optionsOf(select)).toContainEqual({ value: '3', label: '3 (default)', disabled: false });
    choose(select, '5');
    await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ botExchangeCap: 5 })));
    expect(select).toHaveValue('5');
    unmount();
    render(<LocaleProvider><dl data-testid="none"><BotExchangeCapSetting read={async () => { throw new Error('404'); }} /></dl></LocaleProvider>);
    await act(async () => undefined);
    expect(screen.getByTestId('none')).toBeEmptyDOMElement();
  });
});

/** Build's rows as a 0.7.7 Host serves them: every group message takes reactions. */
const reactable = (edit: (build: Scene) => void = () => {}) => scenesWith(build => {
  const history = build.history as unknown as { items: Array<Record<string, unknown>> };
  const thread = build.thread as unknown as { root: Record<string, unknown>; items: Array<Record<string, unknown>> };
  for (const row of [...history.items, thread.root, ...thread.items]) row.reactions = [];
  edit(build);
});

describe('reactions in a group channel (0.7.6 chips and picker)', () => {
  const reactionHost = (refuse = false) => stubHost(call => {
    const match = /^\/api\/pa\/channels\/build\/entries\/([^/]+)\/reactions\/([^/]+)$/.exec(call.path);
    if (match) {
      if (refuse) return undefined;
      const emoji = decodeURIComponent(match[2]!);
      return { version: 1, entryId: match[1], revision: 5, reactions: call.method === 'PUT' ? [{ emoji, actorId: 'owner' }] : [] };
    }
    return baseHost(call);
  });

  it('reacts on a channel message through the channel’s route, and takes it back', async () => {
    const calls = reactionHost();
    const { user } = await setup({ scenes: reactable() });
    const conversation = screen.getByTestId('conversation-build');
    await user.click(within(conversation).getByTestId('react-question'));
    await user.click(screen.getAllByRole('option').find(option => option.dataset.emoji === '👍')!);
    const chip = await within(conversation).findByTestId('chip-question-👍');
    expect(chip).toHaveAttribute('aria-pressed', 'true');
    await waitFor(() => expect(calls.filter(call => call.path.includes('/reactions/'))).toHaveLength(1));
    expect(calls.find(call => call.path.includes('/reactions/'))).toMatchObject({ method: 'PUT', path: `/api/pa/channels/build/entries/question/reactions/${encodeURIComponent('👍')}` });
    // Never the DM bot route.
    expect(calls.some(call => call.path.startsWith('/api/pa/bots/'))).toBe(false);
    await user.click(chip);
    await waitFor(() => expect(within(conversation).queryByTestId('chip-question-👍')).toBeNull());
    expect(calls.filter(call => call.path.includes('/reactions/')).map(call => call.method)).toEqual(['PUT', 'DELETE']);
  });

  it('works on a reply in the channel’s thread too', async () => {
    const calls = reactionHost();
    const { user } = await setup({ scenes: reactable(), pane: { kind: 'thread', rootId: 'question' } });
    const pane = await screen.findByTestId('thread-pane');
    await user.click(await within(pane).findByTestId('react-private-thread'));
    await user.click(screen.getAllByRole('option').find(option => option.dataset.emoji === '🎉')!);
    expect(await within(pane).findByTestId('chip-private-thread-🎉')).toHaveAttribute('aria-pressed', 'true');
    await waitFor(() => expect(calls.some(call => call.method === 'PUT' && call.path.startsWith('/api/pa/channels/build/entries/private-thread/reactions/'))).toBe(true));
  });

  it('rolls back when the Host refuses', async () => {
    reactionHost(true);
    const { user } = await setup({ scenes: reactable() });
    const conversation = screen.getByTestId('conversation-build');
    await user.click(within(conversation).getByTestId('react-question'));
    await user.click(screen.getAllByRole('option').find(option => option.dataset.emoji === '👍')!);
    await waitFor(() => expect(within(conversation).queryByTestId('chip-question-👍')).toBeNull());
  });

  it('shows the reactions the Host keeps, the owner’s as mine', async () => {
    reactionHost();
    await setup({ scenes: reactable(build => {
      (build.history as unknown as { items: Array<Record<string, unknown>> }).items[0]!.reactions = [{ emoji: '✅', actorId: 'owner' }];
    }) });
    expect(await screen.findByTestId('chip-question-✅')).toHaveAttribute('aria-pressed', 'true');
  });
});

describe('Offline · Retry', () => {
  it('retries an offline delivery by its dispatch; one without a dispatch offers no Retry', async () => {
    const calls = stubHost(call => {
      if (call.method === 'POST' && call.path === '/api/pa/channels/build/dispatches/dp-7/retry') {
        return { ...position, dispatchId: 'dp-7', state: 'queued', queuePosition: 1 };
      }
      return baseHost(call);
    });
    const { user } = await setup({ scenes: scenesWith(build => {
      (build.history as unknown as { items: Array<Record<string, unknown>> }).items[0]!.deliveries = [
        { botId: 'review', dispatchId: 'dp-7', state: 'offline', error: 'Studio is offline' },
        { botId: 'inbox', state: 'failed' },
      ];
    }) });
    const offline = screen.getByTestId('delivery-question-review');
    expect(offline).toHaveTextContent('Review · Offline · Retry');
    expect(within(screen.getByTestId('delivery-question-inbox')).queryByRole('button')).toBeNull();
    await user.click(within(offline).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(calls.some(call => call.path.endsWith('/dispatches/dp-7/retry'))).toBe(true));
    expect(calls.find(call => call.path.endsWith('/retry'))!.body).toMatchObject({ channelId: 'build', epoch: 'epoch-1', dispatchId: 'dp-7' });
  });
});
