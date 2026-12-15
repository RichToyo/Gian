import { act, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../src/i18n/index.js';
import { createRemoteSettingsController } from '../src/remote-settings/production.js';
import { SettingsRemotePage } from '../src/components/SettingsRemotePage.js';
import { HistoryCommitBody } from '../src/components/HistoryCommitBody.js';
import { ConversationStore } from '../src/conversations/conversation-store.js';
import { ConversationView } from '../src/conversations/ConversationView.js';
import { fixtureConversations, fixtureRooms } from '../src/conversations/fixture-conversations.js';
import { clearScopeMemory } from '../src/conversations/scope-memory.js';
import { GroupSlotsProvider } from '../src/bots/groups/GroupSlotsProvider.js';
import { markScheduleDeleting, unmarkScheduleDeleting, useScheduleDetail } from '../src/controllers/use-schedules.js';
import { notifyScheduleChanged } from '../src/presentation/schedule-sync.js';
import type { BotView } from '../src/bots/bots-client.js';
import type { SheetTab } from '../src/types.js';

describe('Phase 1 Round 2 UI regressions', () => {
  beforeEach(() => { clearScopeMemory(); });
  afterEach(() => {
    unmarkScheduleDeleting('sched-del-1');
    vi.unstubAllGlobals();
  });

  it('P1R2-BUG-02: Settings -> Remote & Devices renders not-enrolled state cleanly with Go Host snapshot', async () => {
    const goHostSnapshot = {
      enrolled: false,
      account: null,
      host_id: null,
      host_name: null,
      server_url: null,
      public_url: null,
      connection: 'offline',
      last_heartbeat_at: null,
      server_identity_fingerprint: null,
      pending_identity_fingerprint: null,
      identity_changed_at: null,
      pairing: null,
      pending_pairings: [],
      devices: [],
    };
    const controller = createRemoteSettingsController({
      pollIntervalMs: 60_000,
      fetchFn: vi.fn(async () => new Response(JSON.stringify(goHostSnapshot), { status: 200 })),
    });
    const view = render(<LocaleProvider><SettingsRemotePage controller={controller} /></LocaleProvider>);
    try {
      await screen.findByText('Connect Remote Server');
      expect(screen.queryByText(/Local connection status is unavailable/)).toBeNull();
      expect(screen.queryByText(/Loading Remote connection status/)).toBeNull();
      expect(controller.getState().error ?? null).toBeNull();
      expect(controller.getState().enrollment.kind).toBe('not-enrolled');
    } finally {
      view.unmount();
      controller.dispose?.();
    }
  });

  it('P1R2-BUG-03: Git History commit diff viewer renders real author, date, +N -M, and added badge', async () => {
    const sha = '0239586abcdef0123456789abcdef0123456789a';
    const commitDetail = {
      sha,
      parents: [],
      author: { name: 'Rich QA', email: 'rich@example.com' },
      authoredAt: '2026-12-14T07:30:00Z',
      committedAt: '2026-12-14T07:30:00Z',
      subject: 'Initial commit with hello',
      bodyPreview: '',
      body: '',
      refs: [{ kind: 'local', name: 'refs/heads/main', shortName: 'main', target: sha }],
      isMerge: false,
      isRoot: true,
      base: '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
      files: [{ path: 'hello.txt', status: 'added', added: 3, removed: 0, binary: false }],
    };
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => {
      const s = String(url);
      if (s.endsWith(`/history/${sha}/reachability`)) {
        return new Response(JSON.stringify({ sha, reachable: true }), { status: 200 });
      }
      if (s.includes(`/history/${sha}/diff`)) {
        return new Response(JSON.stringify({
          sha,
          base: commitDetail.base,
          path: 'hello.txt',
          diff: 'diff --git a/hello.txt b/hello.txt\nnew file mode 100644\n--- /dev/null\n+++ b/hello.txt\n@@ -0,0 +1,3 @@\n+line 1\n+line 2\n+line 3\n',
          truncated: false,
        }), { status: 200 });
      }
      if (s.endsWith(`/history/${sha}`)) {
        return new Response(JSON.stringify(commitDetail), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    }));

    const tab: SheetTab = {
      id: 'tab-commit-1',
      kind: 'history-commit',
      title: '0239586',
      workingTreeId: 'ws:demo',
      commitSha: sha,
    };

    render(
      <LocaleProvider>
        <HistoryCommitBody tab={tab} />
      </LocaleProvider>,
    );

    await screen.findByText('Rich QA');
    expect(document.body.textContent).not.toContain('Invalid Date');
    expect(document.body.textContent).not.toContain('NaN');
    expect(screen.getAllByText('+3').length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText('hello.txt')).toBeInTheDocument();
    const statusBadges = Array.from(document.querySelectorAll('.cs-badge')).map(el => el.textContent?.trim());
    expect(statusBadges).toContain('A');
    expect(statusBadges).not.toContain('?');
  });

  it('P1R2-BUG-05: Local group channel composer renders a single @ button and singular/plural member copy', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL, init?: RequestInit) => {
      const s = String(url);
      if (s === '/api/remote/settings') {
        return new Response(JSON.stringify({ enrolled: false, connection: 'offline', pairing: null, pending_pairings: [], devices: [] }), { status: 200 });
      }
      if (s === '/api/pa/remote-bots') return new Response(JSON.stringify({ items: [] }), { status: 200 });
      if (s.includes('/hints/query')) {
        const body = init?.body ? JSON.parse(String(init.body)) as { rootId?: string | null } : {};
        return new Response(JSON.stringify({ channelId: 'build', epoch: 'epoch-1', revision: 4, rootId: body.rootId ?? null, hints: [] }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    }));

    const bot = (id: string, name: string) => ({ id, name, icon: 'bot', color: 'blue' }) as unknown as BotView;

    // Case 1: 1 bot member -> "You and 1 bot" + single @ button in rich IM composer.
    const singleScenes = fixtureRooms();
    singleScenes[0]!.directory.items[0]!.members = [
      { kind: 'owner', id: 'owner', name: 'Owner' },
      { kind: 'bot', id: 'inbox', name: 'Inbox' },
    ];
    const store1 = new ConversationStore(fixtureConversations(singleScenes));
    await act(async () => { await store1.loadDirectory(); });
    const view1 = render(
      <LocaleProvider>
        <GroupSlotsProvider runtime={{ store: store1, bots: [bot('inbox', 'Inbox')], openChannel: vi.fn() }} probe={async () => ({ botExchangeCap: 3 })}>
          <ConversationView store={store1} channelId="build" bots={new Map()} pane={null} onPane={() => undefined}
                            onOpenWorker={() => undefined} im={{}} />
        </GroupSlotsProvider>
      </LocaleProvider>,
    );

    await screen.findByTestId('timeline');
    expect(screen.getByText('You and 1 bot')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('mention-open')).toBeInTheDocument());
    const form = screen.getByTestId('main-composer');
    expect(within(form).queryByTestId('main-composer-at')).toBeNull();
    expect(within(form).getAllByTestId('mention-open')).toHaveLength(1);
    view1.unmount();

    // Case 2: 2 bot members -> "You and 2 bots".
    const multiScenes = fixtureRooms();
    multiScenes[0]!.directory.items[0]!.members = [
      { kind: 'owner', id: 'owner', name: 'Owner' },
      { kind: 'bot', id: 'inbox', name: 'Inbox' },
      { kind: 'bot', id: 'review', name: 'Review' },
    ];
    const store2 = new ConversationStore(fixtureConversations(multiScenes));
    await act(async () => { await store2.loadDirectory(); });
    const view2 = render(
      <LocaleProvider>
        <GroupSlotsProvider runtime={{ store: store2, bots: [bot('inbox', 'Inbox'), bot('review', 'Review')], openChannel: vi.fn() }} probe={async () => ({ botExchangeCap: 3 })}>
          <ConversationView store={store2} channelId="build" bots={new Map()} pane={null} onPane={() => undefined}
                            onOpenWorker={() => undefined} im={{}} />
        </GroupSlotsProvider>
      </LocaleProvider>,
    );
    await screen.findByTestId('timeline');
    expect(screen.getByText('You and 2 bots')).toBeInTheDocument();
    view2.unmount();
  });

  it('Minor 404 #2: deleting a selected schedule suppresses WS schedule:changed refetches for the deleted ID', async () => {
    const requestedUrls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => {
      const s = String(url);
      requestedUrls.push(s);
      if (s.includes('/runs')) {
        return new Response(JSON.stringify({ runs: [], next_cursor: null }), { status: 200 });
      }
      return new Response(JSON.stringify({
        id: 'sched-del-1',
        name: 'Temp Schedule',
        status: 'active',
        revision: 1,
        control_session_id: 's1',
        prompt: 'ping',
        timezone: 'UTC',
        misfire_policy: 'skip',
        trigger: { kind: 'interval', every_minutes: 60 },
        next_run_at: null,
        last_run_at: null,
      }), { status: 200 });
    }));

    function Probe() {
      const detail = useScheduleDetail('sched-del-1');
      return <div data-testid="probe">{detail.schedule?.name ?? 'loading'}</div>;
    }

    render(<Probe />);
    await screen.findByText('Temp Schedule');
    const callsBeforeDelete = requestedUrls.length;

    // Simulate Delete starting -> WS schedule:changed arrives while delete is in flight.
    markScheduleDeleting('sched-del-1');
    act(() => {
      notifyScheduleChanged({ type: 'schedule:changed', schedule_id: 'sched-del-1' });
    });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(requestedUrls.length).toBe(callsBeforeDelete);
  });
});
