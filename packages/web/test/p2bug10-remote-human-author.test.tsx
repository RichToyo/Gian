import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../src/i18n/index.js';
import {
  MessageActionsContext,
  TimelineRows,
  type BotLook,
} from '../src/conversations/ConversationMessages.js';
import { timelineItems } from '../src/conversations/thread-model.js';
import type { ConversationHistory } from '../src/conversations/shared-types.js';

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('P2-BUG-10: remote human peer author rendering', () => {
  it('renders local self as You, remote human peers with display name/@handle and monogram (no BOT tag), and remote bots with host label and BOT tag', () => {
    const history: ConversationHistory = {
      channelId: 'conv_p2bug10',
      epoch: '1',
      revision: 4,
      readThrough: 4,
      deliveredThrough: 4,
      visibleFence: 'im:conv_p2bug10:4',
      nextCursor: null,
      newerCursor: null,
      items: [
        {
          kind: 'post',
          id: 'msg-self',
          seq: 1,
          createdAt: 1_700_000_001_000,
          author: { kind: 'owner', id: 'owner', name: 'Owner' },
          text: 'Hello from local self',
          mentionedBotIds: [],
          attachments: [],
          summary: { replyCount: 0, latestReply: null, hasUnreadReplies: false },
        },
        {
          kind: 'post',
          id: 'msg-alice',
          seq: 2,
          createdAt: 1_700_000_002_000,
          author: { kind: 'human', id: 'mem_alice_r2', name: 'Alice R2' },
          text: 'Hello from Alice',
          mentionedBotIds: [],
          attachments: [],
          summary: { replyCount: 0, latestReply: null, hasUnreadReplies: false },
        },
        {
          kind: 'post',
          id: 'msg-bob',
          seq: 3,
          createdAt: 1_700_000_003_000,
          author: { kind: 'human', id: 'mem_bob_r2', name: '@bob_r2' },
          text: 'Hello from Bob handle',
          mentionedBotIds: [],
          attachments: [],
          summary: { replyCount: 0, latestReply: null, hasUnreadReplies: false },
        },
        {
          kind: 'post',
          id: 'msg-rbot',
          seq: 4,
          createdAt: 1_700_000_004_000,
          author: {
            kind: 'bot',
            id: 'mem_bot_r2',
            name: 'CloudPubBot0204',
            remote: {
              environmentId: 'Alice-Mac-R2',
              environmentName: 'Alice-Mac-R2',
              remoteBotId: 'mem_bot_r2',
              connected: true,
            },
          },
          text: 'Hello from remote bot',
          mentionedBotIds: [],
          attachments: [],
          summary: { replyCount: 0, latestReply: null, hasUnreadReplies: false },
        },
      ],
    };

    const bots = new Map<string, BotLook>();
    const onEdit = vi.fn(async () => undefined);

    render(
      <LocaleProvider>
        <MessageActionsContext.Provider value={{ edits: new Map(), edit: onEdit, remoteBots: true }}>
          <TimelineRows
            items={timelineItems(history, { newDivider: false })}
            bots={bots}
            channelId={history.channelId}
            openThread={() => undefined}
          />
        </MessageActionsContext.Provider>
      </LocaleProvider>,
    );

    // 1. Local self renders as "You" with edit button and no BOT tag.
    const selfRow = screen.getByTestId('post-msg-self');
    expect(selfRow.getAttribute('data-author')).toBe('owner');
    expect(within(selfRow).getByText('You')).toBeTruthy();
    expect(within(selfRow).queryByText('BOT')).toBeNull();
    // v0.8.2 WS-5b: Edit lives in the hover bar's More menu.
    fireEvent.click(within(selfRow).getByTestId('act-more-msg-self'));
    expect(within(selfRow).getByTestId('act-edit-msg-self')).toBeTruthy();

    // 2. Remote human peer (Alice R2) renders real display name & "A" avatar, NOT "You", NO BOT tag, NOT editable.
    const aliceRow = screen.getByTestId('post-msg-alice');
    expect(aliceRow.getAttribute('data-author')).toBe('human');
    expect(within(aliceRow).getByText('Alice R2')).toBeTruthy();
    expect(within(aliceRow).queryByText('You')).toBeNull();
    expect(within(aliceRow).queryByText('BOT')).toBeNull();
    expect(within(aliceRow).getByTestId('identity-face').textContent).toBe('A');
    // v0.8.2 WS-5b: Edit lives in the hover bar's More menu.
    fireEvent.click(within(aliceRow).getByTestId('act-more-msg-alice'));
    expect(within(aliceRow).queryByTestId('act-edit-msg-alice')).toBeNull();

    // 3. Handle-only remote human peer renders "@bob_r2", NOT "You", NO BOT tag.
    const bobRow = screen.getByTestId('post-msg-bob');
    expect(bobRow.getAttribute('data-author')).toBe('human');
    expect(within(bobRow).getByText('@bob_r2')).toBeTruthy();
    expect(within(bobRow).queryByText('You')).toBeNull();
    expect(within(bobRow).queryByText('BOT')).toBeNull();
    // v0.8.2 WS-5b: Edit lives in the hover bar's More menu.
    fireEvent.click(within(bobRow).getByTestId('act-more-msg-bob'));
    expect(within(bobRow).queryByTestId('act-edit-msg-bob')).toBeNull();

    // 4. Remote bot renders bot name + host label + BOT badge.
    const botRow = screen.getByTestId('post-msg-rbot');
    expect(botRow.getAttribute('data-author')).toBe('bot');
    expect(within(botRow).getByText('CloudPubBot0204')).toBeTruthy();
    expect(within(botRow).getByTestId('remote-author-msg-rbot').textContent).toContain('Alice-Mac-R2');
    expect(within(botRow).getByText('BOT')).toBeTruthy();
  });
});
