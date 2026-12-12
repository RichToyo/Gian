import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TranslationPreferences, TranslationRecord } from '@gian/shared';
import { LocaleProvider } from '../src/i18n/index.js';
import { ConversationStore } from '../src/conversations/conversation-store.js';
import { ConversationView, type RightPane } from '../src/conversations/ConversationView.js';
import { fixtureConversations, fixtureRooms, type FixtureConversations } from '../src/conversations/fixture-conversations.js';
import { clearScopeMemory } from '../src/conversations/scope-memory.js';
import type { ConversationOwnerSend } from '../src/conversations/shared-types.js';

const PREFS: TranslationPreferences = {
  sending_language: 'en',
  reading_language: 'zh-CN',
  agent_id: 'codex',
  model: 'gpt-5',
};

interface MockImTranslationHost {
  enabledByChannel: Record<string, boolean>;
  resultsByChannel: Record<string, TranslationRecord[]>;
  requests: Array<{ channelId: string; method: string; body: Record<string, unknown> | null }>;
  failNextSend?: string | null;
}

function stubImTranslationHost(initial: Partial<MockImTranslationHost> = {}): MockImTranslationHost {
  const host: MockImTranslationHost = {
    enabledByChannel: { ...(initial.enabledByChannel ?? {}) },
    resultsByChannel: { ...(initial.resultsByChannel ?? {}) },
    requests: [],
    failNextSend: initial.failNextSend ?? null,
  };
  let seq = 0;
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init.method ?? 'GET').toUpperCase();
    const body = typeof init.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null;
    const match = /^\/api\/im\/([^/]+)\/translation\/(.+)$/.exec(url);
    if (!match) {
      return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
    }
    const channelId = decodeURIComponent(match[1]!);
    const tail = match[2]!;
    host.requests.push({ channelId, method, body });

    if (tail === 'state' && method === 'GET') {
      return new Response(JSON.stringify({
        enabled: Boolean(host.enabledByChannel[channelId]),
        revision: 1,
        configRevision: 1,
        preferences: PREFS,
        results: host.resultsByChannel[channelId] ?? [],
        automatic: {},
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (tail === 'state' && method === 'PATCH') {
      const enabled = Boolean(body?.enabled);
      host.enabledByChannel[channelId] = enabled;
      return new Response(JSON.stringify({ enabled }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (tail === 'requests' && method === 'POST') {
      const purpose = body?.purpose as 'send' | 'read';
      const text = String(body?.text ?? '');
      const sourceId = typeof body?.sourceId === 'string' ? body.sourceId : undefined;
      if (purpose === 'send' && host.failNextSend) {
        const message = host.failNextSend;
        host.failNextSend = null;
        return new Response(JSON.stringify({ error: message }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      seq += 1;
      const targetLanguage = purpose === 'send' ? PREFS.sending_language : PREFS.reading_language;
      const record: TranslationRecord = {
        id: `tr-${seq}`,
        sessionId: channelId,
        sourceText: text,
        text: purpose === 'send' ? `[EN] ${text}` : `[ZH] ${text}`,
        targetLanguage,
        agentId: PREFS.agent_id,
        model: PREFS.model,
        purpose,
        ...(sourceId ? { sourceId } : {}),
      };
      if (purpose === 'read' && sourceId) {
        host.resultsByChannel[channelId] = [...(host.resultsByChannel[channelId] ?? []), record];
      }
      return new Response(JSON.stringify(record), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (tail.startsWith('requests/') && method === 'DELETE') {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
  }));
  return host;
}

const sendsOf = (adapter: FixtureConversations) =>
  adapter.writes.filter(write => write.op === 'send').map(write => write.input as ConversationOwnerSend);

async function mountRoom(roomIndex: 0 | 1, initialPane: RightPane = null) {
  const rooms = fixtureRooms();
  const room = rooms[roomIndex]!;
  const channelId = room.directory.items[0]!.channelId;
  const adapter = fixtureConversations(rooms);
  const store = new ConversationStore(adapter);
  await act(async () => { await store.loadDirectory(); });
  function Harness() {
    const [pane, setPane] = useState<RightPane>(initialPane);
    return (
      <ConversationView
        store={store}
        channelId={channelId}
        bots={new Map()}
        pane={pane}
        onPane={setPane}
        onOpenWorker={() => undefined}
      />
    );
  }
  const rendered = render(<LocaleProvider><Harness /></LocaleProvider>);
  await screen.findByTestId('timeline');
  await screen.findByTestId('main-composer-translate');
  return { ...rendered, room, channelId, adapter, store, user: userEvent.setup() };
}

describe('IM translation (Bot DM, Group Channel, and Thread)', () => {
  beforeEach(() => {
    clearScopeMemory();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    clearScopeMemory();
  });

  it('Bot DM: never auto-translates incoming messages, supports manual Translate with cache/reopen persistence, and auto-translates outgoing sends when toggled on', async () => {
    const host = stubImTranslationHost();
    const { room, channelId, adapter, unmount, user } = await mountRoom(1);
    const botMsg = room.history.items.find(item => item.author.kind === 'bot' && item.text.trim().length > 0)!;
    const ownerMsg = room.history.items.find(item => item.author.kind === 'owner' && item.text.trim().length > 0);
    expect(botMsg).toBeTruthy();

    // Incoming bot message has manual Translate button; owner message does not.
    const translateBtn = screen.getByTestId(`translate-${botMsg.id}`);
    if (ownerMsg) expect(screen.queryByTestId(`translate-${ownerMsg.id}`)).toBeNull();
    // Crucial: ZERO automatic translation requests fired on incoming message arrival!
    expect(host.requests.filter(req => req.method === 'POST')).toHaveLength(0);
    expect(screen.queryByTestId(`im-translation-${botMsg.id}`)).toBeNull();

    // Clicking manual Translate translates on demand and renders below the message.
    await user.click(translateBtn);
    const block = await screen.findByTestId(`im-translation-${botMsg.id}`);
    expect(block.textContent).toContain(`[ZH] ${botMsg.text}`);
    expect(host.requests.filter(req => req.method === 'POST')).toHaveLength(1);

    // Clicking again collapses; clicking a third time re-expands from cache with zero new requests.
    await user.click(translateBtn);
    expect(screen.queryByTestId(`im-translation-${botMsg.id}`)).toBeNull();
    await user.click(translateBtn);
    expect((await screen.findByTestId(`im-translation-${botMsg.id}`)).textContent).toContain(`[ZH] ${botMsg.text}`);
    expect(host.requests.filter(req => req.method === 'POST')).toHaveLength(1);

    // Outgoing send with auto-translate OFF sends original text directly.
    const mainForm = screen.getByTestId('main-composer');
    const textarea = within(mainForm).getByRole('textbox');
    await user.type(textarea, 'Bonjour le monde{Enter}');
    await waitFor(() => expect(sendsOf(adapter)).toHaveLength(1));
    expect(sendsOf(adapter)[0]!.text).toBe('Bonjour le monde');
    expect(host.requests.filter(req => req.method === 'POST')).toHaveLength(1);

    // Toggle outgoing auto-translate ON -> PATCH state, then send translates before dispatching.
    const autoToggle = screen.getByTestId('main-composer-translate');
    await user.click(autoToggle);
    await waitFor(() => expect(autoToggle.getAttribute('aria-pressed')).toBe('true'));

    await user.type(textarea, 'Veuillez lancer les tests{Enter}');
    await waitFor(() => expect(sendsOf(adapter)).toHaveLength(2));
    expect(sendsOf(adapter)[1]!.text).toBe('[EN] Veuillez lancer les tests');
    expect(host.requests.filter(req => req.method === 'POST' && req.body?.purpose === 'send')).toHaveLength(1);

    // Re-mounting the DM restores the persisted cached incoming translation without triggering any new POST!
    unmount();
    const postsBeforeReopen = host.requests.filter(req => req.method === 'POST').length;
    await mountRoom(1);
    expect(host.enabledByChannel[channelId]).toBe(true);
    expect((await screen.findByTestId(`im-translation-${botMsg.id}`)).textContent).toContain(`[ZH] ${botMsg.text}`);
    expect(host.requests.filter(req => req.method === 'POST').length).toBe(postsBeforeReopen);
  });

  it('Group Channel & Thread: supports manual incoming translate and outgoing auto-translate with retry/send-original fallback', async () => {
    const rooms = fixtureRooms();
    const groupRoom = rooms[0]!;
    const groupChannelId = groupRoom.directory.items[0]!.channelId;
    const threadRootId = groupRoom.thread.root.id;
    const threadBotReply = groupRoom.thread.items.find(item => item.author.kind === 'bot' && item.text.trim().length > 0)!;
    expect(threadBotReply).toBeTruthy();

    const host = stubImTranslationHost({
      enabledByChannel: { [groupChannelId]: true },
      failNextSend: 'Temporary translation error',
    });
    const { adapter, user } = await mountRoom(0, { kind: 'thread', rootId: threadRootId });

    // Confirm thread pane loaded and ZERO automatic translation ran on incoming messages in timeline or thread.
    const threadPane = await screen.findByTestId('thread-pane');
    const threadTranslateBtn = await within(threadPane).findByTestId(`translate-${threadBotReply.id}`);
    expect(host.requests.filter(req => req.method === 'POST')).toHaveLength(0);

    // Manual Translate inside the Thread translates the incoming reply on demand.
    await user.click(threadTranslateBtn);
    const replyTranslation = await within(threadPane).findByTestId(`im-translation-${threadBotReply.id}`);
    expect(replyTranslation.textContent).toContain(`[ZH] ${threadBotReply.text}`);

    // Group main composer: first send fails translation -> keeps draft intact and offers Retry / Send original.
    const mainForm = screen.getByTestId('main-composer');
    const mainInput = within(mainForm).getByRole('textbox') as HTMLTextAreaElement;
    await user.type(mainInput, 'Publier la version 0.7.9{Enter}');
    const failRow = await within(mainForm).findByTestId('main-composer-translate-status');
    expect(failRow.textContent).toContain('Temporary translation error');
    expect(mainInput.value).toBe('Publier la version 0.7.9');
    expect(sendsOf(adapter)).toHaveLength(0);

    // Retry translation succeeds and dispatches translated text.
    await user.click(within(mainForm).getByTestId('main-composer-translate-retry'));
    await waitFor(() => expect(sendsOf(adapter)).toHaveLength(1));
    expect(sendsOf(adapter)[0]!.text).toBe('[EN] Publier la version 0.7.9');

    // Thread composer shares channel auto-translate ON and translates outgoing thread replies before dispatch.
    const threadForm = within(threadPane).getByTestId('thread-composer');
    const threadToggle = within(threadForm).getByTestId('thread-composer-translate');
    expect(threadToggle.getAttribute('aria-pressed')).toBe('true');
    const threadInput = within(threadForm).getByRole('textbox');
    await user.type(threadInput, 'Recu, je traite cela maintenant{Enter}');
    await waitFor(() => expect(sendsOf(adapter)).toHaveLength(2));
    expect(sendsOf(adapter)[1]!.action).toBe('reply');
    expect(sendsOf(adapter)[1]!.text).toBe('[EN] Recu, je traite cela maintenant');

    // Send original shortcut works when translation fails.
    host.failNextSend = 'Provider busy';
    await user.type(threadInput, 'Envoyer le texte original{Enter}');
    await within(threadForm).findByTestId('thread-composer-translate-status');
    await user.click(within(threadForm).getByTestId('thread-composer-send-original'));
    await waitFor(() => expect(sendsOf(adapter)).toHaveLength(3));
    expect(sendsOf(adapter)[2]!.text).toBe('Envoyer le texte original');
  });
});
