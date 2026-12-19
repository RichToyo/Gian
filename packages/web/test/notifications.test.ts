import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AttentionBurstCoalescer,
  type AttentionMessage,
} from '@gian/shared';
import {
  DEFAULT_DEVICE_NOTIFICATION_PREFS,
  browserNotificationPermission,
  loadDeviceNotificationPrefs,
  maybeNotifyForAttention,
  nativeNotificationPreferencesForMigration,
  requestDesktopNotificationPermission,
  resetAttentionBurstState,
  saveDeviceNotificationPrefs,
  surfaceShowsAttention,
  visibleNotificationSurfaces,
  visibleSessionOf,
} from '../src/notifications.js';
import { tabKey, type TabRef } from '../src/workbench/model.js';

class FakeNotification {
  static permission: NotificationPermission = 'granted';
  static requestPermission = vi.fn(async () => FakeNotification.permission);
  static instances: FakeNotification[] = [];

  onclick: ((this: Notification, ev: Event) => unknown) | null = null;
  onclose: ((this: Notification, ev: Event) => unknown) | null = null;
  onerror: ((this: Notification, ev: Event) => unknown) | null = null;
  readonly close = vi.fn();

  constructor(
    readonly title: string,
    readonly options?: NotificationOptions,
  ) {
    FakeNotification.instances.push(this);
  }
}

const originalNotification = globalThis.Notification;

function installNotification(permission: NotificationPermission) {
  FakeNotification.permission = permission;
  FakeNotification.instances = [];
  FakeNotification.requestPermission = vi.fn(async () => FakeNotification.permission);
  Object.defineProperty(globalThis, 'Notification', {
    configurable: true,
    writable: true,
    value: FakeNotification,
  });
}

function attention(overrides: Partial<AttentionMessage> = {}): AttentionMessage {
  return {
    type: 'attention',
    id: 'gian:attention:abc123',
    session_id: 'sess-1',
    turn: 3,
    kind: 'turn-completed',
    timestamp: Date.now(),
    title: 'Turn completed',
    body: 'The agent finished turn 3.',
    provider: 'codex',
    ...overrides,
  };
}

function focusWindow(focused: boolean) {
  vi.spyOn(document, 'hasFocus').mockReturnValue(focused);
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    value: focused ? 'visible' : 'hidden',
  });
}

describe('device notification preferences', () => {
  beforeEach(() => {
    localStorage.clear();
    delete window.gianDesktop;
    installNotification('granted');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    Object.defineProperty(globalThis, 'Notification', {
      configurable: true,
      writable: true,
      value: originalNotification,
    });
  });

  it('loads device-level defaults when storage is empty', () => {
    expect(loadDeviceNotificationPrefs()).toEqual(DEFAULT_DEVICE_NOTIFICATION_PREFS);
  });

  it('migrates only consent and sound from the v1 five-key format', () => {
    localStorage.setItem('gian.notificationPrefs.v1', JSON.stringify({
      desktop: true,
      sessionDone: false,
      approvalNeeded: false,
      errors: false,
      sound: true,
    }));

    expect(loadDeviceNotificationPrefs()).toEqual({ desktop: true, sound: true });
    // The retired kind switches must not survive into v2 storage.
    expect(JSON.parse(localStorage.getItem('gian.notificationPrefs.v2')!)).toEqual({
      desktop: true,
      sound: true,
    });
  });

  it('prefers v2 storage over v1 once both exist', () => {
    localStorage.setItem('gian.notificationPrefs.v1', JSON.stringify({ desktop: true, sound: true }));
    saveDeviceNotificationPrefs({ desktop: false, sound: false });
    expect(loadDeviceNotificationPrefs()).toEqual({ desktop: false, sound: false });
  });

  it('requests browser notification permission from a user gesture path', async () => {
    installNotification('default');
    FakeNotification.requestPermission = vi.fn(async () => 'granted');

    await expect(requestDesktopNotificationPermission()).resolves.toBe('granted');
    expect(FakeNotification.requestPermission).toHaveBeenCalledTimes(1);
  });

  it('migrates native delivery only from previously granted consent', () => {
    saveDeviceNotificationPrefs({ desktop: true, sound: true });
    expect(nativeNotificationPreferencesForMigration()).toEqual({
      desktop: true,
      sound: true,
    });
    installNotification('default');
    expect(nativeNotificationPreferencesForMigration().desktop).toBe(false);
  });
});

describe('maybeNotifyForAttention', () => {
  beforeEach(() => {
    localStorage.clear();
    resetAttentionBurstState();
    delete window.gianDesktop;
    installNotification('granted');
    focusWindow(false);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    resetAttentionBurstState();
    Object.defineProperty(globalThis, 'Notification', {
      configurable: true,
      writable: true,
      value: originalNotification,
    });
  });

  it('localizes semantic events with the UI language and the safe session name', () => {
    const message = attention({
      kind: 'question',
      event: 'answer_needed',
      session_name: 'Release planning',
      // A semantic message's legacy fields mirror the English contract
      // (attention.ts validators require it); the client must not render them.
      title: 'Release planning',
      body: 'Answer needed',
    });
    const sent = maybeNotifyForAttention(message, {
      visible: [],
      localizeEvent: event => (event === 'answer_needed' ? 'Answer needed' : event),
      untitledLabel: 'Untitled',
    });
    expect(sent).toBe(true);
    expect(FakeNotification.instances[0]!.title).toBe('Release planning');
    expect(FakeNotification.instances[0]!.options?.body).toBe('Answer needed');
  });

  it('an empty semantic session name falls back to the localized untitled label', () => {
    const message = attention({
      kind: 'turn-completed',
      event: 'turn_complete',
      session_name: '',
      title: '',
      body: 'Turn complete',
    });
    maybeNotifyForAttention(message, {
      visible: [],
      localizeEvent: () => 'Turn complete',
      untitledLabel: 'Untitled conversation',
    });
    expect(FakeNotification.instances[0]!.title).toBe('Untitled conversation');
  });

  it('localizes the schedule-confirmation arm without a turn', () => {
    const message: import('@gian/shared').ScheduleConfirmationAttentionMessage = {
      type: 'attention',
      id: 'gian:attention:conf1',
      session_id: 'sess-1',
      kind: 'approval',
      timestamp: Date.now(),
      title: 'Release watch',
      body: 'Approval needed',
      provider: 'codex',
      event: 'approval_needed',
      session_name: 'Release watch',
      target: { type: 'schedule_confirmation', confirmation_id: 'conf-1' },
      inbox_ref: { id: 'inbox-1', generation: 1 },
    };
    const sent = maybeNotifyForAttention(message, {
      visible: [],
      localizeEvent: event => (event === 'approval_needed' ? 'Approval needed' : event),
      untitledLabel: 'Untitled',
    });
    expect(sent).toBe(true);
    expect(FakeNotification.instances[0]!.title).toBe('Release watch');
    expect(FakeNotification.instances[0]!.options?.body).toBe('Approval needed');
  });

  it('delivers the Host text verbatim with the attention id as the tag', () => {
    const message = attention();
    const sent = maybeNotifyForAttention(message, { visible: [] });

    expect(sent).toBe(true);
    expect(FakeNotification.instances).toHaveLength(1);
    expect(FakeNotification.instances[0]!.title).toBe('Turn completed');
    expect(FakeNotification.instances[0]!.options?.body).toBe('The agent finished turn 3.');
    expect(FakeNotification.instances[0]!.options?.tag).toBe('gian:attention:abc123');
    expect(FakeNotification.instances[0]!.options?.silent).toBe(true);
  });

  it('honors the device sound preference', () => {
    saveDeviceNotificationPrefs({ desktop: true, sound: true });
    maybeNotifyForAttention(attention(), { visible: [] });
    expect(FakeNotification.instances[0]!.options?.silent).toBe(false);
  });

  it('does not notify when device consent is off', () => {
    saveDeviceNotificationPrefs({ desktop: false, sound: false });

    expect(maybeNotifyForAttention(attention(), { visible: [] })).toBe(false);
    expect(FakeNotification.instances).toHaveLength(0);
  });

  it('does not notify when browser permission has not been granted', () => {
    installNotification('default');

    expect(maybeNotifyForAttention(attention(), { visible: [] })).toBe(false);
    expect(FakeNotification.instances).toHaveLength(0);
  });

  it('suppresses the session already visible in a focused window only', () => {
    focusWindow(true);

    expect(maybeNotifyForAttention(attention(), { visible: [{ kind: 'session', sessionId: 'sess-1' }] })).toBe(false);
    expect(maybeNotifyForAttention(attention({ id: 'other' }), { visible: [{ kind: 'session', sessionId: 'sess-2' }] }))
      .toBe(true);
    expect(FakeNotification.instances).toHaveLength(1);
  });

  it('notifies a visible session while the window is unfocused', () => {
    focusWindow(false);

    expect(maybeNotifyForAttention(attention(), { visible: [{ kind: 'session', sessionId: 'sess-1' }] })).toBe(true);
  });

  it('the renderer fallback stays quiet for a visible thread, and notifies for a hidden one', () => {
    focusWindow(true);
    const thread = (rootId: string) => ({ ...attention({ id: `entry-${rootId}` }),
      target: { type: 'channel_entry' as const, channel_id: 'build', epoch: 'epoch-1', root_id: rootId, entry_id: 'reply-2' } });
    const visible = [{ kind: 'conversation' as const, channelId: 'build', threadRootId: 'question' }];
    expect(maybeNotifyForAttention(thread('question'), { visible })).toBe(false);
    expect(maybeNotifyForAttention(thread('other'), { visible })).toBe(true);
  });

  it('leaves signed desktop delivery to Electron main to avoid duplicates', () => {
    window.gianDesktop = {
      notifications: {
        native: true,
      } as NonNullable<typeof window.gianDesktop>['notifications'],
    };

    expect(maybeNotifyForAttention(attention(), { visible: [] })).toBe(false);
    expect(FakeNotification.instances).toHaveLength(0);
  });

  it('reports unsupported when Notification is absent', () => {
    Reflect.deleteProperty(globalThis, 'Notification');

    expect(browserNotificationPermission()).toBe('unsupported');
    expect(maybeNotifyForAttention(attention(), { visible: [] })).toBe(false);
  });

  it('clicking focuses the window, navigates, and closes the notification', () => {
    const onClick = vi.fn();
    const focus = vi.spyOn(window, 'focus').mockImplementation(() => undefined);
    maybeNotifyForAttention(attention(), { visible: [], onClick });

    FakeNotification.instances[0]!.onclick?.call(
      FakeNotification.instances[0]! as unknown as Notification,
      new Event('click'),
    );
    expect(focus).toHaveBeenCalledTimes(1);
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(FakeNotification.instances[0]!.close).toHaveBeenCalledTimes(1);
  });

  it('coalesces sequential channel_entry notifications within the burst window', () => {
    saveDeviceNotificationPrefs({ desktop: true, sound: true });
    let clock = 5_000;
    const coalescer = new AttentionBurstCoalescer({ windowMs: 6_000 });
    const now = () => clock;
    const entry = (
      id: string,
      channelId = 'ch-1',
      rootId: string | null = null,
      overrides: Partial<Extract<AttentionMessage, { turn: number }>> = {},
    ): AttentionMessage => ({
      ...attention({
        id,
        session_id: 'bot-1',
        kind: 'turn-completed',
        event: 'turn_complete',
        session_name: 'Planner',
        title: 'Planner',
        body: 'Turn complete',
      }),
      target: { type: 'channel_entry', channel_id: channelId, epoch: 'ep-1', root_id: rootId, entry_id: id },
      ...overrides,
    });

    // 1st message notifies immediately with sound.
    expect(maybeNotifyForAttention(entry('m1'), { visible: [], now, burstCoalescer: coalescer })).toBe(true);
    expect(FakeNotification.instances[0]!.options).toMatchObject({
      tag: 'm1',
      body: 'Turn complete',
      silent: false,
    });

    // 2nd and 3rd reuse m1's tag, silence sound, and update count.
    clock += 2_000;
    expect(maybeNotifyForAttention(entry('m2'), { visible: [], now, burstCoalescer: coalescer })).toBe(true);
    expect(FakeNotification.instances[1]!.options).toMatchObject({
      tag: 'm1',
      body: '2 new messages',
      silent: true,
    });

    // Stale onclose from replaced m1 must not clear the active burst.
    FakeNotification.instances[0]!.onclose?.call(
      FakeNotification.instances[0]! as unknown as Notification,
      new Event('close'),
    );

    clock += 3_000;
    expect(maybeNotifyForAttention(entry('m3'), { visible: [], now, burstCoalescer: coalescer })).toBe(true);
    expect(FakeNotification.instances[2]!.options).toMatchObject({
      tag: 'm1',
      body: '3 new messages',
      silent: true,
    });

    // Different conversation and urgent question are not coalesced.
    expect(maybeNotifyForAttention(entry('other-ch', 'ch-2'), { visible: [], now, burstCoalescer: coalescer })).toBe(true);
    expect(FakeNotification.instances[3]!.options).toMatchObject({
      tag: 'other-ch',
      body: 'Turn complete',
      silent: false,
    });

    expect(maybeNotifyForAttention(entry('ask-1', 'ch-1', null, {
      kind: 'question',
      event: 'answer_needed',
      body: 'Answer needed',
      inbox_ref: { id: 'inbox-1', generation: 1 },
    }), { visible: [], now, burstCoalescer: coalescer })).toBe(true);
    expect(FakeNotification.instances[4]!.options).toMatchObject({
      tag: 'ask-1',
      body: 'Answer needed',
      silent: false,
    });

    // After the window expires, the next message notifies normally again with a new tag.
    clock += 6_000;
    expect(maybeNotifyForAttention(entry('m4'), { visible: [], now, burstCoalescer: coalescer })).toBe(true);
    expect(FakeNotification.instances[5]!.options).toMatchObject({
      tag: 'm4',
      body: 'Turn complete',
      silent: false,
    });
  });
});

describe('what is on screen, for suppression (R-UI4)', () => {
  const tab = (ref: TabRef) => ({ id: tabKey(ref), ref, preview: false });
  const pane = (id: string, refs: TabRef[], active: TabRef | null) => ({ id, tabs: refs.map(tab), activeTabId: active ? tabKey(active) : null, recent: [] });
  const chat1: TabRef = { kind: 'chat', sessionId: 'sess-1' };
  const build: TabRef = { kind: 'conversation', channelId: 'build' };
  const settings: TabRef = { kind: 'settings' };
  const threads = (open: Record<string, string>) => (channelId: string) => open[channelId] ?? null;

  it('is each pane’s front tab: a chat’s session, a conversation and its open sidebar thread', () => {
    expect(visibleNotificationSurfaces({ panes: [pane('p1', [chat1, build], chat1)], focusedPaneId: 'p1' }, threads({})))
      .toEqual([{ kind: 'session', sessionId: 'sess-1' }]);
    expect(visibleNotificationSurfaces({ panes: [pane('p1', [chat1, build], build)], focusedPaneId: 'p1' }, threads({ build: 'question' })))
      .toEqual([{ kind: 'conversation', channelId: 'build', threadRootId: 'question' }]);
    expect(visibleNotificationSurfaces({ panes: [pane('p1', [build], build)], focusedPaneId: 'p1' }, threads({})))
      .toEqual([{ kind: 'conversation', channelId: 'build', threadRootId: null }]);
  });

  it('never the last-selected session behind another tab (a conversation, Settings)', () => {
    const surfaces = visibleNotificationSurfaces({ panes: [pane('p1', [chat1, build], build)], focusedPaneId: 'p1' }, threads({}));
    expect(visibleSessionOf(surfaces)).toBeNull();
    expect(surfaceShowsAttention(surfaces, { session_id: 'sess-1' })).toBe(false);
    expect(visibleNotificationSurfaces({ panes: [pane('p1', [chat1, settings], settings)], focusedPaneId: 'p1' }, threads({}))).toEqual([]);
    expect(visibleNotificationSurfaces({ panes: [pane('p1', [], null)], focusedPaneId: 'p1' }, threads({}))).toEqual([]);
  });

  it('both panes of a split, the focused one first', () => {
    const surfaces = visibleNotificationSurfaces({ panes: [pane('p1', [chat1], chat1), pane('p2', [build], build)], focusedPaneId: 'p2' }, threads({}));
    expect(surfaces).toEqual([{ kind: 'conversation', channelId: 'build', threadRootId: null }, { kind: 'session', sessionId: 'sess-1' }]);
    expect(visibleSessionOf(surfaces)).toBe('sess-1');
  });

  it('a channel_entry: a post while its conversation shows; a thread reply only while that thread is open', () => {
    const entry = (rootId: string | null) => ({ session_id: 'bot-session',
      target: { type: 'channel_entry' as const, channel_id: 'build', epoch: 'epoch-1', root_id: rootId, entry_id: 'reply-2' } });
    const conversation = (threadRootId: string | null) => [{ kind: 'conversation' as const, channelId: 'build', threadRootId }];
    expect(surfaceShowsAttention(conversation(null), entry(null))).toBe(true);
    expect(surfaceShowsAttention(conversation('question'), entry(null))).toBe(true);
    expect(surfaceShowsAttention(conversation('question'), entry('question'))).toBe(true);
    expect(surfaceShowsAttention(conversation(null), entry('question'))).toBe(false);
    expect(surfaceShowsAttention(conversation('other'), entry('question'))).toBe(false);
    expect(surfaceShowsAttention([{ kind: 'conversation', channelId: 'ops', threadRootId: null }], entry(null))).toBe(false);
    // The bot's own session on screen does not hide a conversation entry.
    expect(surfaceShowsAttention([{ kind: 'session', sessionId: 'bot-session' }], entry(null))).toBe(false);
  });
});
