// 0.8 receipts on local conversations (lane B, S04; PRD §4.5 A lines
// 170–174, M2.1–M2.4): stored deliveries become bot-attributed chips
// (👀 accepted, 🔨 generic working, ✅ done, ❌ failed) or plain delivery
// lines (Queued (#N), Offline · Retry, · Paused, · Cancelled); nothing shows
// before pickup (R3); the row is chips → reactions → + with lines below
// (R4); same-name bots get no badge, the host shows on hover (P3); phases
// the Host reports (extras `phases`, M2.H) win; the working bar sits above
// the composer.
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import * as api from '../src/api.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { ConversationStore } from '../src/conversations/conversation-store.js';
import { ConversationView } from '../src/conversations/ConversationView.js';
import { fixtureConversations, fixtureRooms } from '../src/conversations/fixture-conversations.js';
import { deriveScopePendingStatus } from '../src/conversations/delivery-status.js';
import { LocalImExtrasContext } from '../src/conversations/local-im-extras.js';
import { createMockLocalImExtras, fixturePhases } from '../src/conversations/local-im-extras-mock.js';
import { messageReceipts, phaseKey, scopeActivity } from '../src/conversations/receipts-model.js';
import { clearScopeMemory } from '../src/conversations/scope-memory.js';
import type { ConversationMessage } from '../src/conversations/shared-types.js';

beforeAll(() => { Element.prototype.scrollIntoView ??= function scrollIntoView() {}; });
afterEach(() => clearScopeMemory());

type Delivery = NonNullable<ConversationMessage['deliveries']>[number];
const message = (deliveries: Delivery[]) => ({ id: 'm', deliveries } as unknown as ConversationMessage);

describe('receipts model', () => {
  it('says nothing before pickup and maps the rest to chips or plain lines', () => {
    expect(messageReceipts(message([{ botId: 'a', state: 'pending' }]))).toEqual({ chips: [], lines: [] });
    const { chips, lines } = messageReceipts(message([
      { botId: 'a', state: 'accepted' }, { botId: 'b', state: 'working' }, { botId: 'c', state: 'done' },
      { botId: 'd', state: 'queued', queuePosition: 2 }, { botId: 'e', state: 'offline', dispatchId: 'dp' },
      { botId: 'f', state: 'paused' }, { botId: 'g', state: 'cancelled' }, { botId: 'h', state: 'failed', error: 'Boom' },
    ]));
    expect(chips).toEqual([
      { botId: 'a', phase: 'picked_up' }, { botId: 'b', phase: 'working' }, { botId: 'c', phase: 'done' }, { botId: 'h', phase: 'failed' },
    ]);
    expect(lines.map(line => `${line.botId}:${line.state}`)).toEqual(['d:queued', 'e:offline', 'f:paused', 'g:cancelled', 'h:failed']);
    expect(lines.find(line => line.botId === 'h')).toMatchObject({ error: 'Boom' });
  });

  it('lets a reported phase win (the full ladder), still silent for a pending send without one', () => {
    const phases = new Map([[phaseKey('m', 'a'), 'thinking' as const], [phaseKey('m', 'b'), 'needs_you' as const], [phaseKey('m', 'z'), 'delegating' as const]]);
    const { chips } = messageReceipts(message([{ botId: 'a', state: 'working' }, { botId: 'b', state: 'queued' }, { botId: 'c', state: 'pending' }]), phases);
    expect(chips).toEqual([{ botId: 'a', phase: 'thinking' }, { botId: 'b', phase: 'needs_you' }, { botId: 'z', phase: 'delegating' }]);
    expect(scopeActivity([message([{ botId: 'a', state: 'working' }, { botId: 'b', state: 'queued' }])], phases)).toEqual({ working: ['a', 'z'], waiting: ['b'] });
  });
});

async function view(edit: (deliveries: Delivery[][]) => void, extras = createMockLocalImExtras({ without: ['phases'] }), options: { remoteReview?: boolean } = {}) {
  const scenes = fixtureRooms();
  const build = scenes[0]! as unknown as { history: { items: Array<{ deliveries?: Delivery[] }> }; directory: { items: Array<{ members: Array<Record<string, unknown>> }> } };
  const lists: Delivery[][] = [[]];
  edit(lists);
  build.history.items[0]!.deliveries = lists[0]!;
  if (options.remoteReview) {
    const review = build.directory.items[0]!.members.find(member => member.id === 'review')!;
    review.remote = { environmentId: 'env-mini', environmentName: 'Mac mini', remoteBotId: 'review', connected: true };
  }
  const store = new ConversationStore(fixtureConversations(scenes as never));
  await act(async () => { await store.loadDirectory(); });
  const bots = new Map([['inbox', { id: 'inbox', name: 'Inbox' }], ['review', { id: 'review', name: 'Review' }]]);
  render(
    <LocaleProvider>
      <LocalImExtrasContext.Provider value={extras}>
        <ConversationView store={store} channelId="build" bots={bots} pane={null} onPane={() => undefined} onOpenWorker={() => undefined} />
      </LocalImExtrasContext.Provider>
    </LocaleProvider>,
  );
  return screen.findByTestId('conversation-build');
}

describe('a message its bot gets once its agent has changed (v0.8.5)', () => {
  const held = new Map([[phaseKey('m', 'a'), 'held' as const]]);

  it('is Queued as long as its delivery says only accepted', () => {
    expect(messageReceipts(message([{ botId: 'a', state: 'accepted' }]), held)).toEqual({ chips: [], lines: [{ botId: 'a', state: 'queued' }] });
    expect(messageReceipts(message([{ botId: 'a', state: 'working' }]), held)).toEqual({ chips: [{ botId: 'a', phase: 'working' }], lines: [] });
    // A question that is gone from the page leaves nothing behind.
    expect(messageReceipts(message([]), held)).toEqual({ chips: [], lines: [] });
  });

  it('counts as waiting for the bot, not as the bot’s work', () => {
    const waits = [message([{ botId: 'a', state: 'accepted' }])];
    expect(scopeActivity(waits, held)).toEqual({ working: [], waiting: [] });
    expect(deriveScopePendingStatus(waits, new Map([['a', { id: 'a', name: 'Inbox' }]]), held)).toMatchObject({ state: 'queued', bots: [{ id: 'a', name: 'Inbox' }] });
    expect(deriveScopePendingStatus(waits, new Map())).toBeNull();
  });
});

describe('receipts on a local conversation', () => {
  it('shows a wake failure and retries the exact IM receipt', async () => {
    const error = 'RUNTIME_UNAVAILABLE: Antigravity session did not hydrate model configOptions.';
    const root = await view(lists => { lists[0] = [{ botId: 'inbox', state: 'failed', dispatchId: 'im-receipt:bot_inbox', error }]; });
    const pill = await within(root).findByTestId('delivery-question-inbox');
    expect(pill).toHaveTextContent('Inbox · Failed');
    expect(pill).toHaveAttribute('data-tip', error);
    expect(within(root).getByTestId('delivery-error-question-inbox')).toHaveTextContent(error);
    const request = vi.spyOn(api, 'imRequest').mockResolvedValue({ receipts: [] });
    try {
      fireEvent.click(within(pill).getByRole('button', { name: 'Retry' }));
      await waitFor(() => expect(request).toHaveBeenCalledWith('conversations/build/messages/question/receipts/bot_inbox/retry', 'POST', {}));
    } finally {
      request.mockRestore();
    }
  });

  it('shows nothing under a just-sent message (no “Sending to…”), and no working bar', async () => {
    const root = await view(lists => { lists[0] = [{ botId: 'inbox', state: 'pending' }]; });
    await within(within(root).getByTestId('post-question')).findByText('Check the build');
    expect(within(root).queryByTestId('receipts-question')).toBeNull();
    expect(within(root).queryByTestId('deliveries-question')).toBeNull();
    expect(root).not.toHaveTextContent('Sending to');
    expect(within(root).queryByTestId('timeline-live-status')).toBeNull();
  });

  it('puts chips in the Seen by strip and delivery lines on their own line below', async () => {
    const root = await view(lists => { lists[0] = [{ botId: 'inbox', state: 'working' }, { botId: 'review', state: 'queued', queuePosition: 2 }]; });
    const row = await within(root).findByTestId('receipts-question');
    const chip = within(row).getByTestId('receipt-question-inbox');
    expect(chip).toHaveAttribute('data-phase', 'working');
    expect(chip).toHaveAccessibleName('Inbox: Working');
    const lines = within(root).getByTestId('deliveries-question');
    expect(row.compareDocumentPosition(lines) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(lines).toHaveTextContent('Review · Queued (#2)');
    expect(within(lines).queryByText(/Working/)).toBeNull();
    // The working bar sits above the composer, outside the scrolling timeline.
    const bar = within(root).getByTestId('timeline-live-status');
    expect(bar).toHaveTextContent('Inbox is working…');
    expect(bar.closest('.cv-scroll')).toBeNull();
  });

  it('keeps a failure visible: ❌ chip plus its reason line', async () => {
    const root = await view(lists => { lists[0] = [{ botId: 'inbox', state: 'failed', error: 'Agent crashed' }, { botId: 'review', state: 'done' }]; });
    expect(await within(root).findByTestId('receipt-question-inbox')).toHaveAttribute('data-phase', 'failed');
    expect(within(root).getByTestId('receipt-question-review')).toHaveAttribute('data-phase', 'done');
    expect(within(root).getByTestId('delivery-error-question-inbox')).toHaveTextContent('Agent crashed');
  });

  it('gives a same-name remote bot no extra badge; its host shows on hover', async () => {
    const root = await view(lists => { lists[0] = [{ botId: 'review', state: 'accepted' }, { botId: 'inbox', state: 'paused' }]; }, undefined, { remoteReview: true });
    const chip = await within(root).findByTestId('receipt-question-review');
    expect(chip).toHaveAttribute('data-tip', 'Review @ Mac mini · Picked up');
    expect(chip).not.toHaveTextContent('Mac mini');
    expect(within(root).getByTestId('delivery-question-inbox')).toHaveTextContent('Inbox · Paused');
  });

  it('shows the full ladder when the Host reports phases (mocked, M2.H)', async () => {
    const extras = createMockLocalImExtras({ phases: fixturePhases() });
    const root = await view(lists => { lists[0] = [{ botId: 'inbox', state: 'working' }]; }, extras);
    await within(root).findByTestId('receipt-question-inbox');
    await waitFor(() => expect(within(root).getByTestId('receipt-question-inbox')).toHaveAttribute('data-phase', 'delegating'));
    expect(within(root).getByTestId('receipt-question-review')).toHaveAttribute('data-phase', 'done');
    expect(extras.calls).toContain('phases:build');
  });
});
