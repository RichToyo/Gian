import { render, screen, within } from '@testing-library/react';
import { vi } from 'vitest';
import type { ConversationSummary, Member, Message, SessionResponse } from '../src/api/contract';
import { RouterProvider } from '../src/app/router';
import { Sidebar } from '../src/features/sidebar/Sidebar';
import { ConversationView } from '../src/features/conversation/ConversationView';
import { MessageRow } from '../src/features/conversation/MessageRow';
import { SessionProvider } from '../src/stores/session';
import sessionFixture from '../src/mocks/fixtures/session.json';

const toyo: Member = {
  id: 'mem_toyo',
  kind: 'human',
  handle: 'toyo',
  display_name: 'Toyo',
  avatar_url: null,
  status: 'active',
  presence: 'online',
};

const botMember: Member = {
  id: 'mem_bot_1',
  kind: 'bot',
  handle: 'tab-router',
  display_name: 'Tab Router',
  avatar_url: null,
  status: 'active',
  presence: 'online',
  metadata: {
    look: {
      kind: 'image',
      dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
    },
  },
};

const session: SessionResponse = {
  ...(sessionFixture.session as SessionResponse),
  member: toyo,
  csrf_token: 'test-csrf',
};

const securityDm: ConversationSummary = {
  id: 'conv_sec',
  kind: 'dm',
  name: 'Gian Security',
  topic: null,
  dm_key: 'security:mem_toyo',
  is_security: true,
  discoverable: false,
  archived_at: null,
  members: [toyo],
  last_message: null,
  read_cursor: null,
  unread_count: 0,
  mention_count: 0,
  thread_unread_count: 0,
  pending_ask_count: 0,
};

const botDm: ConversationSummary = {
  id: 'conv_bot',
  kind: 'dm',
  name: null,
  topic: null,
  dm_key: 'mem_bot_1:mem_toyo',
  is_security: false,
  peer: botMember,
  discoverable: false,
  archived_at: null,
  members: [toyo, botMember],
  last_message: null,
  read_cursor: null,
  unread_count: 0,
  mention_count: 0,
  thread_unread_count: 0,
  pending_ask_count: 0,
};

const unresolvedDm: ConversationSummary = {
  id: 'conv_unknown',
  kind: 'dm',
  name: null,
  topic: null,
  dm_key: 'mem_missing:mem_toyo',
  is_security: false,
  discoverable: false,
  archived_at: null,
  members: [toyo],
  last_message: null,
  read_cursor: null,
  unread_count: 0,
  mention_count: 0,
  thread_unread_count: 0,
  pending_ask_count: 0,
};

function mockSessionFetch(messages: Message[] = []) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
    const url = String(input);
    if (url.endsWith('/session')) return Response.json(session);
    if (url.includes('/messages')) return Response.json({ messages, has_more: false });
    if (url.endsWith('/members')) return Response.json({ members: [toyo, botMember] });
    return Response.json({});
  });
}

describe('DM labels, header layout, and security notice sender', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders distinct sidebar labels and never falls back normal DMs to Gian Security', async () => {
    mockSessionFetch();
    const botDmViaDirectory: ConversationSummary = {
      ...botDm,
      id: 'conv_bot_dir',
      peer: null,
      members: [],
    };
    render(
      <RouterProvider>
        <SessionProvider>
          <Sidebar
            conversations={[securityDm, botDmViaDirectory, unresolvedDm]}
            membersById={{ [toyo.id]: toyo, [botMember.id]: botMember }}
            onCreated={() => undefined}
            onRefresh={() => undefined}
          />
        </SessionProvider>
      </RouterProvider>,
    );

    const securityLinks = await screen.findAllByText('Gian Security');
    expect(securityLinks).toHaveLength(1);

    const botRow = screen.getByRole('link', { name: /Tab Router/ });
    expect(within(botRow).getByText('BOT')).toBeInTheDocument();
    expect(within(botRow).getByRole('img', { name: 'Tab Router avatar' })).toHaveAttribute('src', 'data:image/png;base64,iVBORw0KGgo=');
    expect(botRow.querySelector('.presence-dot.online')).not.toBeNull();

    const unresolvedRow = screen.getByRole('link', { name: /Direct message/ });
    expect(unresolvedRow).toHaveTextContent('Direct message');
    expect(unresolvedRow).not.toHaveTextContent('Gian Security');
  });

  it('shows Gian Security header for security DM and never duplicates Direct message', async () => {
    mockSessionFetch();
    const { container, rerender } = render(
      <RouterProvider>
        <SessionProvider>
          <ConversationView conversation={securityDm} onInfo={() => undefined} />
        </SessionProvider>
      </RouterProvider>,
    );

    const header = await screen.findByRole('banner');
    expect(within(header).getByText('Gian Security')).toBeInTheDocument();
    expect(header.textContent).not.toContain('Direct messageDirect message');
    expect(container.querySelector('.security-avatar')).not.toBeNull();

    rerender(
      <RouterProvider>
        <SessionProvider>
          <ConversationView conversation={botDm} onInfo={() => undefined} />
        </SessionProvider>
      </RouterProvider>,
    );
    expect(within(header).getByText('Tab Router')).toBeInTheDocument();
    expect(header.textContent).toContain('@tab-router');
    expect(header.textContent).toContain('Online');

    rerender(
      <RouterProvider>
        <SessionProvider>
          <ConversationView conversation={unresolvedDm} onInfo={() => undefined} />
        </SessionProvider>
      </RouterProvider>,
    );
    expect(within(header).getAllByText('Direct message')).toHaveLength(1);
    expect(header.textContent).not.toContain('Direct messageDirect message');
  });

  it('renders security_notice sender as Gian Security instead of the signed-in user', async () => {
    mockSessionFetch();
    const notice: Message = {
      id: 'msg_sec_1',
      conversation_id: 'conv_sec',
      sender_member_id: toyo.id,
      client_msg_id: 'sec-1',
      kind: 'security_notice',
      body: 'A new device signed in.',
      root_id: null,
      mentions: [],
      reply_count: 0,
      last_reply_at: null,
      also_send: false,
      created_at: '2026-12-17T12:00:00Z',
      edited_at: null,
      reactions: [],
      attachments: [],
    };
    const { container } = render(
      <RouterProvider>
        <SessionProvider>
          <MessageRow
            message={notice}
            conversation={securityDm}
            membersById={{ [toyo.id]: toyo }}
            onThread={() => undefined}
            onRetry={() => undefined}
            onDiscard={() => undefined}
            onChange={() => undefined}
          />
        </SessionProvider>
      </RouterProvider>,
    );

    expect(await screen.findByText('Gian Security')).toBeInTheDocument();
    expect(screen.queryByText('Toyo')).not.toBeInTheDocument();
    expect(container.querySelector('.security-avatar')).not.toBeNull();
  });

  it('resolves non-self message senders from membersById without falling back to session user', async () => {
    mockSessionFetch();
    const botMsg: Message = {
      id: 'msg_bot_1',
      conversation_id: 'conv_bot',
      sender_member_id: botMember.id,
      client_msg_id: 'bot-1',
      kind: 'text',
      body: 'Hello from bot',
      root_id: null,
      mentions: [],
      reply_count: 0,
      last_reply_at: null,
      also_send: false,
      created_at: '2026-12-17T12:01:00Z',
      edited_at: null,
      reactions: [],
      attachments: [],
    };
    render(
      <RouterProvider>
        <SessionProvider>
          <MessageRow
            message={botMsg}
            conversation={{ ...botDm, members: [] }}
            membersById={{ [botMember.id]: botMember }}
            onThread={() => undefined}
            onRetry={() => undefined}
            onDiscard={() => undefined}
            onChange={() => undefined}
          />
        </SessionProvider>
      </RouterProvider>,
    );

    expect(await screen.findByText('Tab Router')).toBeInTheDocument();
    expect(screen.queryByText('Toyo')).not.toBeInTheDocument();
  });
});
