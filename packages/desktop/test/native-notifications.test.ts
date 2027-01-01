import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { describe, it } from 'node:test';
import type { AttentionMessage } from '@gian/shared';
import type { ScheduleConfirmationAttentionMessage } from '../../shared/src/attention.js';
import {
  attentionControlWithdraws,
  attentionMatchesVisibleSurface,
  DEFAULT_DESKTOP_NOTIFICATION_PREFERENCES,
  deliveredInboxRead,
  desktopNavigationTargetsEqual,
  desktopNotificationContextFromIpc,
  desktopNotificationOsId,
  FileDesktopNotificationPreferenceStore,
  inboxMarkReadHeaders,
  NativeNotificationService,
  attentionLocaleOf,
  formatNativeAttention,
  sanitizeAttentionRefs,
  sanitizeChannelActivations,
  sanitizeDesktopNotificationPreferences,
  type DesktopAttentionRefRecord,
  type DesktopNotificationPreferences,
  type DesktopNotificationTarget,
  type NativeNotificationDelivery,
  type NativeNotificationPayload,
} from '../src/native-notifications.js';

const HOST_ID = 'host-a';

const attention: AttentionMessage = {
  type: 'attention',
  id: 'gian:s1:2:turn-completed:done',
  session_id: 's1',
  turn: 2,
  kind: 'turn-completed',
  timestamp: 100,
  title: 'Gian · Session completed',
  body: 'Turn 2 completed.',
  provider: 'codex',
};

function fixture(
  initial: DesktopNotificationPreferences = {
    ...DEFAULT_DESKTOP_NOTIFICATION_PREFERENCES,
    desktop: true,
  },
  initializeContext = true,
) {
  let saved = { ...initial };
  const shown: Array<{
    payload: NativeNotificationPayload;
    callbacks: Parameters<NativeNotificationDelivery['show']>[1];
  }> = [];
  const activated: unknown[] = [];
  let closed = 0;
  const service = new NativeNotificationService({
    hostId: HOST_ID,
    supported: true,
    store: {
      load: () => saved,
      save: value => { saved = { ...value }; },
    },
    delivery: {
      show(payload, callbacks) {
        shown.push({ payload, callbacks });
        return { close: () => { closed += 1; } };
      },
    },
    onActivate: target => activated.push(target),
  });
  if (initializeContext) {
    service.setWindowFocused(false);
    service.setContext({ visibleSessionId: null });
  }
  return { service, shown, activated, saved: () => saved, closed: () => closed };
}

test('notifies in the background, dedupes, and preserves a safe click target', () => {
  const { service, shown, activated, closed } = fixture();
  assert.equal(service.handleAttention(attention), true);
  assert.equal(service.handleAttention(attention), false);
  assert.deepEqual(shown.map(item => item.payload), [{
    id: desktopNotificationOsId(HOST_ID, { kind: 'attention', notificationId: attention.id }),
    title: attention.title,
    body: attention.body,
    silent: true,
  }]);
  shown[0]!.callbacks.onClick();
  assert.deepEqual(activated, [{
    type: 'session',
    sessionId: 's1',
    turn: 2,
    kind: 'turn-completed',
  }]);
  service.close();
  assert.equal(closed(), 0, 'clicked notifications do not retain active handles');
});

test('a scheduled-run attention activates the Timer run-log target, not a session turn', () => {
  const { service, shown, activated } = fixture();
  const scheduledAttention: AttentionMessage = {
    ...attention,
    id: 'gian:attention:schedule-run-run-1',
    session_id: 'control-session',
    kind: 'error',
    title: 'Scheduled run failed',
    body: 'A scheduled run failed (SCHEDULE_FORK_FAILED). Open the schedule run log for details.',
    schedule: { schedule_id: 'sched-1', run_id: 'run-1' },
  };
  assert.equal(service.handleAttention(scheduledAttention), true);
  shown[0]!.callbacks.onClick();
  assert.deepEqual(activated, [{
    type: 'schedule',
    scheduleId: 'sched-1',
    runId: 'run-1',
  }]);
});

test('suppresses only the session currently visible in a focused window', () => {
  const { service, shown } = fixture();
  service.setWindowFocused(true);
  service.setContext({ visibleSessionId: 's1' });
  assert.equal(service.handleAttention(attention), false);
  assert.equal(service.handleAttention({ ...attention, id: 'other', session_id: 's2' }), true);
  assert.equal(shown.length, 1);
});

test('waits for first renderer visibility context before deciding foreground delivery', () => {
  const { service, shown } = fixture(undefined, false);
  assert.equal(service.handleAttention(attention), false);
  assert.equal(shown.length, 0);
  service.setWindowFocused(true);
  service.setContext({ visibleSessionId: 's1' });
  assert.equal(shown.length, 0);

  const background = { ...attention, id: 'background', session_id: 's2' };
  const next = fixture(undefined, false);
  assert.equal(next.service.handleAttention(background), false);
  next.service.setWindowFocused(true);
  next.service.setContext({ visibleSessionId: 's1' });
  assert.equal(next.shown.length, 1);
});

test('rechecks consent before flushing attention queued during renderer startup', () => {
  const master = fixture(undefined, false);
  assert.equal(master.service.handleAttention(attention), false);
  master.service.updatePreferences({ desktop: false });
  master.service.setWindowFocused(false);
  master.service.setContext({ visibleSessionId: null });
  assert.equal(master.shown.length, 0);
});

test('reset context defers suppression decisions across a renderer reload', () => {
  const { service, shown } = fixture();
  service.setWindowFocused(true);
  service.setContext({ visibleSessionId: 's1' });
  service.resetContext();
  assert.equal(service.handleAttention(attention), false);
  assert.equal(shown.length, 0);
  service.setWindowFocused(false);
  service.setContext({ visibleSessionId: null });
  assert.equal(shown.length, 1);
});

test('device-level preferences hold only consent and sound; sound drives silent delivery', () => {
  const { service, shown, saved } = fixture();
  const state = service.updatePreferences({ desktop: true, sound: true });
  assert.deepEqual(state.preferences, { desktop: true, sound: true });
  assert.deepEqual(saved(), { desktop: true, sound: true });
  // Kind gating is Host-side now: every kind the Host broadcasts is delivered.
  assert.equal(service.handleAttention(attention), true);
  assert.equal(shown[0]!.payload.silent, false);
  service.updatePreferences({ desktop: false });
  assert.equal(service.handleAttention({ ...attention, id: 'question', kind: 'question' }), false);
});

test('legacy preference files migrate to the device-level shape', () => {
  const legacy = {
    desktop: true,
    sessionDone: false,
    approvalNeeded: false,
    errors: true,
    sound: true,
  };
  assert.deepEqual(sanitizeDesktopNotificationPreferences(legacy), {
    desktop: true,
    sound: true,
  });
  assert.deepEqual(sanitizeDesktopNotificationPreferences({}), {
    ...DEFAULT_DESKTOP_NOTIFICATION_PREFERENCES,
  });
});

test('native delivery failure is surfaced without leaking platform details', () => {
  const { service, shown } = fixture();
  const states: string[] = [];
  service.subscribe(state => states.push(String(state.lastError)));
  assert.equal(service.handleAttention(attention), true);
  shown[0]!.callbacks.onFailed();
  assert.equal(service.getState().lastError, 'delivery_failed');
  assert.equal(service.handleAttention({ ...attention, id: 'recovered' }), true);
  assert.equal(service.getState().lastError, null);
  assert.deepEqual(states, ['null', 'delivery_failed', 'null']);
});

test('caps retained native handles when the platform never emits close', () => {
  let closed = 0;
  const callbacks: Array<Parameters<NativeNotificationDelivery['show']>[1]> = [];
  const service = new NativeNotificationService({
    hostId: HOST_ID,
    supported: true,
    maxActiveNotifications: 2,
    store: {
      load: () => ({
        ...DEFAULT_DESKTOP_NOTIFICATION_PREFERENCES,
        desktop: true,
      }),
      save: () => undefined,
    },
    delivery: {
      show(_payload, nextCallbacks) {
        callbacks.push(nextCallbacks);
        return { close: () => { closed += 1; } };
      },
    },
    onActivate: () => undefined,
  });
  service.setWindowFocused(false);
  service.setContext({ visibleSessionId: null });

  for (let index = 0; index < 3; index += 1) {
    assert.equal(service.handleAttention({
      ...attention,
      id: `attention-${index}`,
      turn: index + 1,
    }), true);
  }
  assert.equal(closed, 1, 'the oldest native handle is released at the cap');

  callbacks[1]!.onClick();
  service.close();
  assert.equal(closed, 2, 'clicked handles are removed and only the remaining handle closes');
});

test('revision 0 terminal sentinel withdraws an exact ref ahead of a higher local revision', () => {
  assert.equal(attentionControlWithdraws(
    { revision: 0, read: false, terminal: true },
    5,
  ), true);
  assert.equal(attentionControlWithdraws(
    { revision: 3, read: true, terminal: false },
    5,
  ), false);
  assert.equal(attentionControlWithdraws(
    { revision: 6, read: false, terminal: false },
    5,
  ), false);
  assert.equal(attentionControlWithdraws(
    { revision: 6, read: true, terminal: false },
    5,
  ), true);

  const saved: DesktopAttentionRefRecord[][] = [];
  const shown: Array<Parameters<NativeNotificationDelivery['show']>[1]> = [];
  const removed: string[] = [];
  let allowRemove = true;
  let closed = 0;
  const service = new NativeNotificationService({
    hostId: HOST_ID,
    supported: true,
    store: {
      load: () => ({ ...DEFAULT_DESKTOP_NOTIFICATION_PREFERENCES, desktop: true }),
      save: () => undefined,
    },
    refs: {
      loadRefs: () => [],
      saveRefs: refs => { saved.push(refs.map(ref => ({ ...ref }))); },
    },
    delivery: {
      show(_payload, callbacks) {
        shown.push(callbacks);
        return { close: () => { closed += 1; } };
      },
      remove(id) {
        removed.push(id);
        return allowRemove;
      },
    },
    onActivate: () => undefined,
  });
  service.setWindowFocused(false);
  service.setContext({ visibleSessionId: null });

  const tracked: AttentionMessage = {
    ...attention,
    id: 'os-item-01',
    inbox_ref: { id: 'item-01', generation: 4 },
  };
  const other: AttentionMessage = {
    ...attention,
    id: 'os-item-02',
    inbox_ref: { id: 'item-02', generation: 2 },
  };
  assert.equal(service.handleAttention(tracked), true);
  assert.equal(service.handleAttention(other), true);
  service.applyAttentionControl({
    type: 'attention:control',
    items: [{ id: 'item-01', generation: 4, revision: 5, read: false, terminal: false }],
  });
  service.applyAttentionControl({
    type: 'attention:control',
    items: [{ id: 'item-01', generation: 9, revision: 0, read: false, terminal: true }],
  });
  assert.equal(closed, 0, 'a different generation does not withdraw the shown ref');
  service.applyAttentionControl({
    type: 'attention:control',
    items: [{ id: 'item-01', generation: 4, revision: 3, read: true, terminal: false }],
  });
  assert.equal(closed, 0, 'a stale lower revision does not withdraw');
  assert.equal(shown.length, 2);
  service.applyAttentionControl({
    type: 'attention:control',
    items: [{ id: 'item-01', generation: 4, revision: 8, read: false, terminal: false }],
  });
  assert.equal(shown.length, 2, 'a newer non-terminal revision does not show the notification again');
  assert.equal(closed, 0);
  service.applyAttentionControl({
    type: 'attention:control',
    items: [{ id: 'item-01', generation: 4, revision: 0, read: false, terminal: true }],
  });
  assert.equal(closed, 1, 'revision 0 terminal withdraws the exact ref');
  assert.deepEqual(removed, [
    desktopNotificationOsId(HOST_ID, { kind: 'inbox', id: 'item-01', generation: 4 }),
  ]);
  assert.deepEqual(service.attentionLookupRefs(), [{ id: 'item-02', generation: 2 }]);
  assert.equal(service.handleAttention({ ...tracked, id: 'os-item-01-replay' }), false);
  assert.equal(shown.length, 2, 'withdrawn history does not pop up again');

  service.applyAttentionControl({
    type: 'attention:control',
    items: [{ id: 'item-02', generation: 2, revision: 4, read: false, terminal: false }],
  });
  allowRemove = false;
  const beforeClick = service.attentionLookupRefs();
  shown[1]!.onClick();
  assert.deepEqual(service.attentionLookupRefs(), beforeClick, 'a failed remove keeps the inbox ref');
  shown[1]!.onClose();
  assert.deepEqual(service.attentionLookupRefs(), beforeClick, 'OS dismiss does not retire the inbox ref');
  assert.deepEqual(saved.at(-1), [{
    hostId: HOST_ID,
    osId: desktopNotificationOsId(HOST_ID, { kind: 'inbox', id: 'item-02', generation: 2 }),
    notificationId: 'os-item-02',
    id: 'item-02',
    generation: 2,
    revision: 4,
    activation: {
      type: 'session',
      sessionId: 's1',
      turn: 2,
      kind: 'turn-completed',
      inboxRef: { id: 'item-02', generation: 2 },
    },
  }]);
});

function storedRef(id: string, generation: number, hostId = HOST_ID): DesktopAttentionRefRecord {
  return {
    hostId,
    osId: `os-${hostId}-${id}-${generation}`,
    notificationId: `notification-${id}-${generation}`,
    id,
    generation,
    revision: 5,
    activation: {
      type: 'session',
      sessionId: 's1',
      turn: 2,
      kind: 'question',
      event: 'answer_needed',
      sessionName: 'Design',
      inboxRef: { id, generation },
      target: {
        type: 'session',
        session_id: 's1',
        turn: 2,
        interaction_id: 'call-1',
      },
    },
  };
}

test('preference save keeps this host registry and leaves another host untouched', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gian-notification-refs-'));
  try {
    const path = join(dir, 'notification-preferences.json');
    const store = new FileDesktopNotificationPreferenceStore(path, HOST_ID);
    const other = new FileDesktopNotificationPreferenceStore(path, 'host-b');
    const kept = storedRef('item-01', 4);
    const foreign = storedRef('item-02', 2, 'host-b');
    store.save({ desktop: true, sound: false });
    store.saveRefs([kept, {
      ...kept,
      notificationId: '',
    }]);
    other.saveRefs([foreign]);
    store.save({ desktop: true, sound: true });
    const reloaded = new FileDesktopNotificationPreferenceStore(path, HOST_ID);
    assert.deepEqual(reloaded.load(), { desktop: true, sound: true });
    assert.deepEqual(reloaded.loadRefs(), [kept]);
    assert.deepEqual(other.loadRefs(), [foreign]);

    let removed = false;
    const blocked = new NativeNotificationService({
      hostId: HOST_ID,
      supported: true,
      store: reloaded,
      refs: reloaded,
      delivery: {
        show: () => ({ close() {} }),
        remove() {
          removed = true;
          return false;
        },
      },
      onActivate: () => undefined,
      scheduleWithdrawRetry: () => () => undefined,
    });
    blocked.applyAttentionControl({
      type: 'attention:control',
      items: [{ id: 'item-01', generation: 4, revision: 0, read: false, terminal: true }],
    });
    assert.equal(removed, true, 'restart withdraw calls per-id remove without an in-memory handle');
    assert.equal(blocked.getState().lastError, 'withdraw_failed');
    assert.deepEqual(blocked.attentionLookupRefs(), [{ id: 'item-01', generation: 4 }]);
    assert.deepEqual(reloaded.loadRefs(), [kept]);
    assert.deepEqual(other.loadRefs(), [foreign]);

    const released = new NativeNotificationService({
      hostId: HOST_ID,
      supported: true,
      store: reloaded,
      refs: reloaded,
      delivery: {
        show() { throw new Error('restored history must not be shown again'); },
        remove: () => true,
      },
      onActivate: () => undefined,
    });
    released.applyAttentionControl({
      type: 'attention:control',
      items: [{ id: 'item-01', generation: 4, revision: 0, read: false, terminal: true }],
    });
    assert.deepEqual(released.attentionLookupRefs(), []);
    assert.deepEqual(reloaded.loadRefs(), []);
    assert.deepEqual(other.loadRefs(), [foreign]);
    assert.deepEqual(reloaded.load(), { desktop: true, sound: true });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('semantic click carries the exact inbox ref and dismiss does not activate', () => {
  const { service, shown, activated } = fixture();
  const message: AttentionMessage = {
    ...attention,
    id: 'os-semantic',
    kind: 'question',
    event: 'answer_needed',
    session_name: 'Design',
    title: 'Design',
    body: 'Answer needed',
    inbox_ref: { id: 'item-9', generation: 3 },
    target: { type: 'session', session_id: 's1', turn: 2, interaction_id: 'call-9' },
  };
  assert.equal(service.handleAttention(message), true);
  assert.equal(
    shown[0]!.payload.id,
    desktopNotificationOsId(HOST_ID, { kind: 'inbox', id: 'item-9', generation: 3 }),
  );
  shown[0]!.callbacks.onClose();
  assert.deepEqual(activated, []);
  shown[0]!.callbacks.onClick();
  assert.deepEqual(activated, [{
    type: 'session',
    sessionId: 's1',
    turn: 2,
    kind: 'question',
    event: 'answer_needed',
    sessionName: 'Design',
    inboxRef: { id: 'item-9', generation: 3 },
    target: { type: 'session', session_id: 's1', turn: 2, interaction_id: 'call-9' },
  }]);
});

test('native copy uses the injected locale formatter', () => {
  const shown: NativeNotificationPayload[] = [];
  const service = new NativeNotificationService({
    hostId: HOST_ID,
    supported: true,
    store: {
      load: () => ({ ...DEFAULT_DESKTOP_NOTIFICATION_PREFERENCES, desktop: true }),
      save: () => undefined,
    },
    delivery: {
      show(payload) {
        shown.push(payload);
        return { close() {} };
      },
    },
    format: message => ({
      title: message.session_name?.length ? message.session_name : 'Untitled',
      body: message.event === 'answer_needed' ? 'Answer needed' : 'Turn completed',
    }),
    onActivate: () => undefined,
  });
  service.setWindowFocused(false);
  service.setContext({ visibleSessionId: null });
  assert.equal(service.handleAttention({
    ...attention,
    id: 'os-locale',
    event: 'answer_needed',
    session_name: '',
    title: '',
    body: 'Answer needed',
    kind: 'question',
  }), true);
  assert.deepEqual(shown, [{
    id: desktopNotificationOsId(HOST_ID, { kind: 'attention', notificationId: 'os-locale' }),
    title: 'Untitled',
    body: 'Answer needed',
    silent: true,
  }]);
});

test('control before attention suppresses only that generation', () => {
  const { service, shown } = fixture();
  service.applyAttentionControl({
    type: 'attention:control',
    items: [
      { id: 'item-01', generation: 4, revision: 1, read: true, terminal: false },
      { id: 'item-03', generation: 1, revision: 2, read: false, terminal: false },
    ],
  });
  assert.equal(service.handleAttention({
    ...attention,
    id: 'late-4',
    kind: 'question',
    inbox_ref: { id: 'item-01', generation: 4 },
  }), false);
  assert.equal(service.handleAttention({
    ...attention,
    id: 'late-5',
    session_id: 's1',
    kind: 'question',
    inbox_ref: { id: 'item-01', generation: 5 },
  }), true);
  assert.equal(service.handleAttention({
    ...attention,
    id: 'other-item',
    session_id: 's2',
    kind: 'approval',
    inbox_ref: { id: 'item-03', generation: 1 },
  }), true);
  assert.equal(shown.length, 2);
});

test('suppression is bounded by exact ref and does not cover a session', () => {
  const shown: string[] = [];
  const service = new NativeNotificationService({
    hostId: HOST_ID,
    supported: true,
    maxRememberedIds: 32,
    store: {
      load: () => ({ ...DEFAULT_DESKTOP_NOTIFICATION_PREFERENCES, desktop: true }),
      save: () => undefined,
    },
    delivery: {
      show(payload) {
        shown.push(payload.id);
        return { close() {} };
      },
    },
    onActivate: () => undefined,
  });
  service.setWindowFocused(false);
  service.setContext({ visibleSessionId: null });
  for (let generation = 1; generation <= 33; generation += 1) {
    service.applyAttentionControl({
      type: 'attention:control',
      items: [{ id: 'item-01', generation, revision: 1, read: true, terminal: false }],
    });
  }
  assert.equal(service.handleAttention({
    ...attention,
    id: 'evicted',
    inbox_ref: { id: 'item-01', generation: 1 },
  }), true);
  assert.equal(service.handleAttention({
    ...attention,
    id: 'held',
    inbox_ref: { id: 'item-01', generation: 33 },
  }), false);
  assert.equal(service.handleAttention({
    ...attention,
    id: 'other',
    session_id: 's9',
    inbox_ref: { id: 'item-09', generation: 33 },
  }), true);
  assert.equal(shown.length, 2);
});

test('restored history is reattached without show, and a failed remove can be retried', async () => {
  const record = storedRef('item-01', 4);
  let shows = 0;
  const reclaimed: string[] = [];
  const restored = new NativeNotificationService({
    hostId: HOST_ID,
    supported: true,
    store: {
      load: () => ({ ...DEFAULT_DESKTOP_NOTIFICATION_PREFERENCES, desktop: true }),
      save: () => undefined,
    },
    refs: { loadRefs: () => [record], saveRefs: () => undefined },
    delivery: {
      show() {
        shows += 1;
        return { close() {} };
      },
      reclaim(id) {
        reclaimed.push(id);
        return { close() {} };
      },
    },
    onActivate: () => undefined,
  });
  assert.equal(shows, 0);
  assert.deepEqual(reclaimed, [record.osId]);
  assert.deepEqual(restored.attentionLookupRefs(), [{ id: 'item-01', generation: 4 }]);

  const missed = new NativeNotificationService({
    hostId: HOST_ID,
    supported: true,
    store: {
      load: () => ({ ...DEFAULT_DESKTOP_NOTIFICATION_PREFERENCES, desktop: true }),
      save: () => undefined,
    },
    refs: { loadRefs: () => [record], saveRefs: () => undefined },
    delivery: {
      show() { throw new Error('empty history must not show'); },
      reclaim: () => null,
      remove: () => false,
    },
    onActivate: () => undefined,
  });
  assert.deepEqual(missed.attentionLookupRefs(), [{ id: 'item-01', generation: 4 }]);

  let allowRemove = false;
  const removed: string[] = [];
  const saved: DesktopAttentionRefRecord[][] = [];
  const queued: Array<() => void> = [];
  const service = new NativeNotificationService({
    hostId: HOST_ID,
    supported: true,
    store: {
      load: () => ({ ...DEFAULT_DESKTOP_NOTIFICATION_PREFERENCES, desktop: true }),
      save: () => undefined,
    },
    refs: {
      loadRefs: () => [],
      saveRefs: refs => { saved.push(refs.map(ref => ({ ...ref }))); },
    },
    delivery: {
      show: () => ({ close() {} }),
      remove(id) {
        removed.push(id);
        return Promise.resolve(allowRemove);
      },
    },
    onActivate: () => undefined,
    scheduleWithdrawRetry(run) {
      queued.push(run);
      return () => {
        const index = queued.indexOf(run);
        if (index >= 0) queued.splice(index, 1);
      };
    },
  });
  service.setWindowFocused(false);
  service.setContext({ visibleSessionId: null });
  assert.equal(service.handleAttention({
    ...attention,
    id: 'os-retry',
    inbox_ref: { id: 'item-01', generation: 4 },
  }), true);
  const control = {
    type: 'attention:control' as const,
    items: [{ id: 'item-01', generation: 4, revision: 0, read: false, terminal: true }],
  };
  service.applyAttentionControl(control);
  await Promise.resolve();
  assert.equal(service.getState().lastError, 'withdraw_failed');
  assert.deepEqual(service.attentionLookupRefs(), [{ id: 'item-01', generation: 4 }]);
  assert.equal(queued.length, 1);
  allowRemove = true;
  const retry = queued[0];
  assert.ok(retry);
  retry();
  await Promise.resolve();
  assert.deepEqual(service.attentionLookupRefs(), []);
  assert.equal(service.getState().lastError, null);
  const osId = desktopNotificationOsId(HOST_ID, { kind: 'inbox', id: 'item-01', generation: 4 });
  assert.deepEqual(removed, [osId, osId]);
  assert.equal(saved.at(-1)?.length, 0);
});

test('sanitizeAttentionRefs narrows generation and revision before use', () => {
  const valid = storedRef('item-01', 4);
  assert.deepEqual(sanitizeAttentionRefs([
    { ...valid, generation: undefined, revision: 1 },
    { ...valid, generation: 1.5, revision: 1 },
    { ...valid, generation: 4, revision: Number.NaN },
    { ...valid, hostId: 'other-host' },
  ]), [{ ...valid, hostId: 'other-host' }]);
});

test('delivered inbox read follows the exact navigation object', () => {
  const sent: DesktopNotificationTarget = {
    type: 'session',
    sessionId: 's1',
    turn: 2,
    kind: 'question',
    inboxRef: { id: 'item-9', generation: 3 },
  };
  assert.deepEqual(deliveredInboxRead(sent, sent), { id: 'item-9', generation: 3 });
  const replacement: DesktopNotificationTarget = {
    ...sent,
    inboxRef: { id: 'item-9', generation: 4 },
  };
  assert.equal(deliveredInboxRead(replacement, sent), null);
  assert.equal(deliveredInboxRead({ ...sent, inboxRef: null }, { ...sent, inboxRef: null }), null);
  const schedule: DesktopNotificationTarget = { type: 'schedule', scheduleId: 'sched', runId: 'run' };
  assert.equal(deliveredInboxRead(schedule, schedule), null);
});

test('a failed withdraw retries without another control, and shutdown spends no more removes', () => {
  let scheduled = 0;
  const queued: Array<() => void> = [];
  const removedIds: string[] = [];
  const osId = desktopNotificationOsId(HOST_ID, { kind: 'inbox', id: 'item-01', generation: 4 });
  const otherId = desktopNotificationOsId(HOST_ID, { kind: 'inbox', id: 'item-02', generation: 1 });
  let passId = '';
  const service = new NativeNotificationService({
    hostId: HOST_ID,
    supported: true,
    maxWithdrawFailures: 2,
    store: {
      load: () => ({ desktop: true, sound: false }),
      save: () => undefined,
    },
    refs: { loadRefs: () => [], saveRefs: () => undefined },
    delivery: {
      show: () => ({ close() {} }),
      remove(id) {
        removedIds.push(id);
        return id === passId;
      },
    },
    onActivate: () => undefined,
    scheduleWithdrawRetry(run) {
      scheduled += 1;
      queued.push(run);
      return () => {
        const index = queued.indexOf(run);
        if (index >= 0) queued.splice(index, 1);
      };
    },
  });
  service.setWindowFocused(false);
  service.setContext({ visibleSessionId: null });
  assert.equal(service.handleAttention({
    ...attention,
    id: 'bound-1',
    inbox_ref: { id: 'item-01', generation: 4 },
  }), true);
  service.applyAttentionControl({
    type: 'attention:control',
    items: [{ id: 'item-01', generation: 4, revision: 0, read: false, terminal: true }],
  });
  assert.deepEqual(removedIds, [osId]);
  assert.equal(scheduled, 1);
  assert.equal(service.getState().lastError, 'withdraw_failed');

  assert.equal(service.handleAttention({
    ...attention,
    id: 'bound-2',
    kind: 'approval',
    inbox_ref: { id: 'item-02', generation: 1 },
  }), true);
  assert.equal(service.getState().lastError, 'withdraw_failed', 'another successful show does not resolve the failed withdrawal');
  passId = otherId;
  service.applyAttentionControl({
    type: 'attention:control',
    items: [{ id: 'item-02', generation: 1, revision: 0, read: true, terminal: false }],
  });
  assert.deepEqual(service.attentionLookupRefs(), [{ id: 'item-01', generation: 4 }]);
  assert.equal(service.getState().lastError, 'withdraw_failed');

  service.applyAttentionControl({
    type: 'attention:control',
    items: [{ id: 'item-01', generation: 4, revision: 8, read: false, terminal: false }],
  });
  assert.deepEqual(removedIds, [osId, otherId]);
  assert.equal(scheduled, 1);
  queued[0]?.();
  assert.deepEqual(removedIds, [osId, otherId, osId]);
  assert.equal(scheduled, 1);
  assert.deepEqual(service.attentionLookupRefs(), [{ id: 'item-01', generation: 4 }]);
  assert.equal(service.getState().lastError, 'withdraw_failed');

  let stopped = 0;
  const later: Array<() => void> = [];
  const stopping = new NativeNotificationService({
    hostId: HOST_ID,
    supported: true,
    store: {
      load: () => ({ desktop: true, sound: false }),
      save: () => undefined,
    },
    refs: { loadRefs: () => [], saveRefs: () => undefined },
    delivery: {
      show: () => ({ close() {} }),
      remove() {
        stopped += 1;
        return false;
      },
    },
    onActivate: () => undefined,
    scheduleWithdrawRetry(run) {
      later.push(run);
      return () => {
        const index = later.indexOf(run);
        if (index >= 0) later.splice(index, 1);
      };
    },
  });
  stopping.setWindowFocused(false);
  stopping.setContext({ visibleSessionId: null });
  stopping.handleAttention({
    ...attention,
    id: 'bound-stop',
    inbox_ref: { id: 'item-03', generation: 2 },
  });
  stopping.applyAttentionControl({
    type: 'attention:control',
    items: [{ id: 'item-03', generation: 2, revision: 0, read: false, terminal: true }],
  });
  assert.equal(stopped, 1);
  const stolen = later[0];
  assert.ok(stolen);
  stopping.close();
  assert.equal(later.length, 0);
  stolen();
  assert.equal(stopped, 1);
  assert.deepEqual(stopping.attentionLookupRefs(), [{ id: 'item-03', generation: 2 }]);
});

test('delivery recovery retains per-id withdrawal failures until all clear, independently of registry errors', () => {
  const first = storedRef('item-01', 4);
  const second = storedRef('item-02', 1);
  const removedIds: string[] = [];
  let passId = '';
  let failShow = false;
  let failSave = false;
  const service = new NativeNotificationService({
    hostId: HOST_ID,
    supported: true,
    store: { load: () => ({ desktop: true, sound: false }), save: () => undefined },
    refs: {
      loadRefs: () => [first, second],
      saveRefs: () => { if (failSave) throw new Error('ENOSPC'); },
    },
    delivery: {
      show() {
        if (failShow) throw new Error('delivery unavailable');
        return { close() {} };
      },
      remove(id) { removedIds.push(id); return id === passId; },
    },
    onActivate: () => undefined,
    scheduleWithdrawRetry: () => () => undefined,
  });
  service.setContext({ visibleSessionId: null });
  const withdraw = (ref: DesktopAttentionRefRecord) => service.applyAttentionControl({
    type: 'attention:control',
    items: [{ id: ref.id, generation: ref.generation, revision: ref.revision, read: true, terminal: false }],
  });
  withdraw(first);
  withdraw(second);
  assert.equal(service.getState().lastError, 'withdraw_failed');

  failShow = true;
  assert.equal(service.handleAttention({ ...attention, id: 'delivery-fails' }), false);
  assert.equal(service.getState().lastError, 'delivery_failed');
  failShow = false;
  assert.equal(service.handleAttention({ ...attention, id: 'delivery-recovers' }), true);
  assert.equal(service.getState().lastError, 'withdraw_failed');
  assert.equal(service.getState().registryError, null);

  passId = first.osId;
  withdraw(first);
  assert.deepEqual(service.attentionLookupRefs(), [{ id: second.id, generation: second.generation }, { id: 'session:s1', generation: 2 }]);
  assert.equal(service.getState().lastError, 'withdraw_failed');
  passId = second.osId;
  failSave = true;
  withdraw(second);
  assert.deepEqual(service.attentionLookupRefs(), [{ id: 'session:s1', generation: 2 }]);
  assert.equal(service.getState().lastError, null);
  assert.equal(service.getState().registryError, 'persist_failed');
  assert.deepEqual(removedIds, [first.osId, second.osId, first.osId, second.osId]);
  service.close();
  assert.deepEqual(removedIds, [first.osId, second.osId, first.osId, second.osId]);
});

test('registry save failure stays in memory, does not reject, and a later save rewrites it', async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (error: unknown) => { unhandled.push(error); };
  process.on('unhandledRejection', onUnhandled);
  let fail = true;
  let blow = false;
  const saved: DesktopAttentionRefRecord[][] = [];
  const service = new NativeNotificationService({
    hostId: HOST_ID,
    supported: true,
    store: {
      load: () => ({ desktop: true, sound: false }),
      save: () => undefined,
    },
    refs: {
      loadRefs: () => [],
      saveRefs(refs) {
        if (fail) throw new Error('ENOSPC');
        saved.push(refs.map(ref => ({ ...ref })));
      },
    },
    delivery: {
      show() {
        if (blow) throw new Error('show failed');
        return { close() {} };
      },
      remove: () => Promise.resolve(true),
    },
    onActivate: () => undefined,
    scheduleWithdrawRetry: () => () => undefined,
  });
  try {
    service.setWindowFocused(false);
    service.setContext({ visibleSessionId: null });
    assert.equal(service.handleAttention({
      ...attention,
      id: 'reg-1',
      inbox_ref: { id: 'item-01', generation: 4 },
    }), true);
    assert.deepEqual(service.attentionLookupRefs(), [{ id: 'item-01', generation: 4 }]);
    assert.equal(service.getState().registryError, 'persist_failed');
    assert.equal(service.getState().lastError, null);

    fail = false;
    service.applyAttentionControl({
      type: 'attention:control',
      items: [{ id: 'item-01', generation: 4, revision: 2, read: false, terminal: false }],
    });
    assert.equal(saved.at(-1)?.[0]?.id, 'item-01');
    assert.equal(service.getState().registryError, null);

    fail = true;
    blow = true;
    assert.equal(service.handleAttention({
      ...attention,
      id: 'reg-2',
      inbox_ref: { id: 'item-02', generation: 1 },
    }), false);
    assert.deepEqual(service.attentionLookupRefs(), [{ id: 'item-01', generation: 4 }]);

    blow = false;
    service.applyAttentionControl({
      type: 'attention:control',
      items: [{ id: 'item-01', generation: 4, revision: 2, read: true, terminal: false }],
    });
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(unhandled.length, 0);
    assert.deepEqual(service.attentionLookupRefs(), []);
    assert.equal(service.getState().registryError, 'persist_failed');
    assert.equal(service.getState().lastError, 'delivery_failed');

    fail = false;
    assert.equal(service.handleAttention({
      ...attention,
      id: 'reg-3',
      inbox_ref: { id: 'item-03', generation: 1 },
    }), true);
    assert.deepEqual(saved.at(-1)?.map(ref => ref.id), ['item-03']);
    assert.equal(service.getState().registryError, null);
  } finally {
    service.close();
    process.off('unhandledRejection', onUnhandled);
  }
});

test('legacy notification locale normalizes to English and failed explicit saves retry', () => {
  assert.equal(attentionLocaleOf('en'), 'en');
  assert.equal(attentionLocaleOf('zh-CN'), 'en');
  assert.equal(attentionLocaleOf(null), null);
  assert.equal(attentionLocaleOf('unknown'), null);
  assert.deepEqual(formatNativeAttention({ ...attention, event: 'answer_needed', session_name: '' }), {
    title: 'Untitled', body: 'Answer needed',
  });
  const unicodeName = String.fromCodePoint(0x8bbe, 0x8ba1);
  assert.equal(formatNativeAttention({ ...attention, event: 'turn_complete', session_name: unicodeName }).title, unicodeName);

  const seen: Array<'zh-CN' | 'en' | null> = [];
  let stored: 'zh-CN' | 'en' | null = null;
  let failSave = false;
  const service = new NativeNotificationService({
    hostId: HOST_ID,
    supported: true,
    store: {
      load: () => ({ desktop: true, sound: false }),
      save: () => undefined,
    },
    localeStore: {
      loadLocale: () => stored,
      saveLocale(locale) {
        if (failSave) throw new Error('ENOSPC');
        stored = locale;
      },
    },
    format: (_message, locale) => {
      seen.push(locale);
      return { title: 'Design', body: locale ?? 'os' };
    },
    delivery: { show: () => ({ close() {} }) },
    onActivate: () => undefined,
  });
  service.setWindowFocused(false);
  service.setContext({ visibleSessionId: null });
  assert.equal(service.handleAttention({ ...attention, id: 'loc-1' }), true);
  assert.equal(seen.at(-1), null);

  failSave = true;
  service.setContext({ visibleSessionId: null, locale: 'zh-CN' });
  assert.equal(service.getState().registryError, 'persist_failed');
  assert.equal(service.handleAttention({ ...attention, id: 'loc-2' }), true);
  assert.equal(seen.at(-1), 'en');

  service.setContext({ visibleSessionId: null });
  assert.equal(service.handleAttention({ ...attention, id: 'loc-3' }), true);
  assert.equal(seen.at(-1), 'en');
  assert.equal(stored, null);
  failSave = false;
  service.setContext({ visibleSessionId: null, locale: 'en' });
  assert.equal(stored, 'en');
  service.close();

  const dir = mkdtempSync(join(tmpdir(), 'gian-notification-locale-'));
  try {
    const path = join(dir, 'notification-preferences.json');
    const file = new FileDesktopNotificationPreferenceStore(path, HOST_ID);
    file.saveLocale('zh-CN');
    const legacyBytes = readFileSync(path, 'utf8');
    assert.equal(file.loadLocale(), 'en');
    assert.equal(readFileSync(path, 'utf8'), legacyBytes, 'reading a legacy locale does not rewrite preferences');
    file.save({ desktop: true, sound: true });
    file.saveRefs([storedRef('item-01', 4)]);
    const reloaded = new FileDesktopNotificationPreferenceStore(path, HOST_ID);
    assert.equal(reloaded.loadLocale(), 'en');
    assert.deepEqual(reloaded.load(), { desktop: true, sound: true });
    assert.equal(reloaded.loadRefs().length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('mark-read headers carry the desktop token and the existing session cookie', () => {
  assert.equal(inboxMarkReadHeaders({
    desktopToken: '',
    sessionCookie: 'a'.repeat(32),
    desktopTokenHeader: 'X-Gian-Desktop-Token',
  }), null);
  const cookie = 'ab'.repeat(16);
  const headers = inboxMarkReadHeaders({
    desktopToken: 'desk-token',
    sessionCookie: cookie,
    desktopTokenHeader: 'X-Gian-Desktop-Token',
  });
  assert.equal(headers?.['content-type'], 'application/json');
  assert.equal(headers?.['X-Gian-Desktop-Token'], 'desk-token');
  assert.equal(headers?.cookie, `gian_session=${cookie}`);
  const unsigned = inboxMarkReadHeaders({
    desktopToken: 'desk-token',
    sessionCookie: null,
    desktopTokenHeader: 'X-Gian-Desktop-Token',
  });
  assert.equal(unsigned?.cookie, undefined);
  assert.equal(unsigned?.['X-Gian-Desktop-Token'], 'desk-token');
  const rejected = inboxMarkReadHeaders({
    desktopToken: 'desk-token',
    sessionCookie: 'not a cookie',
    desktopTokenHeader: 'X-Gian-Desktop-Token',
  });
  assert.equal(rejected?.cookie, undefined);
});

const confirmationAttention: ScheduleConfirmationAttentionMessage = {
  type: 'attention',
  id: 'gian:attention:conf-1',
  session_id: 'control-1',
  kind: 'approval',
  timestamp: 100,
  title: 'Control conversation',
  body: 'Approval needed',
  provider: 'codex',
  event: 'approval_needed',
  session_name: 'Control conversation',
  target: { type: 'schedule_confirmation', confirmation_id: 'conf-1' },
  inbox_ref: { id: 'item-conf', generation: 1 },
};

const confirmationNavigation: DesktopNotificationTarget = {
  type: 'schedule_confirmation',
  confirmationId: 'conf-1',
  controlSessionId: 'control-1',
  sessionName: 'Control conversation',
  inboxRef: { id: 'item-conf', generation: 1 },
};

test('a new schedule confirmation names the conversation and opens that confirmation id', () => {
  const saved: DesktopAttentionRefRecord[][] = [];
  const shown: Array<{
    payload: NativeNotificationPayload;
    callbacks: Parameters<NativeNotificationDelivery['show']>[1];
  }> = [];
  const activated: unknown[] = [];
  const service = new NativeNotificationService({
    hostId: HOST_ID,
    supported: true,
    store: {
      load: () => ({ desktop: true, sound: false }),
      save: () => undefined,
    },
    refs: {
      loadRefs: () => [],
      saveRefs: refs => { saved.push(refs.map(ref => ({ ...ref }))); },
    },
    delivery: {
      show(payload, callbacks) {
        shown.push({ payload, callbacks });
        return { close() {} };
      },
    },
    onActivate: target => activated.push(target),
  });
  service.setWindowFocused(false);
  service.setContext({ visibleSessionId: null });
  assert.equal('turn' in confirmationAttention, false);
  assert.equal(service.handleAttention(confirmationAttention), true);
  assert.deepEqual(shown.map(item => item.payload), [{
    id: desktopNotificationOsId(HOST_ID, { kind: 'inbox', id: 'item-conf', generation: 1 }),
    title: 'Control conversation',
    body: 'Approval needed',
    silent: true,
  }]);
  shown[0]!.callbacks.onClick();
  assert.deepEqual(activated, [confirmationNavigation]);
  assert.equal('turn' in (activated[0] as object), false);
  const stored = saved.at(-1)?.[0];
  assert.equal(stored?.activation?.type, 'schedule_confirmation');
  if (stored?.activation?.type === 'schedule_confirmation') {
    assert.equal(stored.activation.confirmationId, 'conf-1');
    assert.equal(stored.activation.controlSessionId, 'control-1');
    assert.deepEqual(stored.activation.inboxRef, { id: 'item-conf', generation: 1 });
  }
  assert.deepEqual(deliveredInboxRead(confirmationNavigation, confirmationNavigation), {
    id: 'item-conf',
    generation: 1,
  });
  assert.equal(desktopNavigationTargetsEqual(confirmationNavigation, {
    type: 'schedule_confirmation',
    confirmationId: 'conf-1',
    controlSessionId: 'control-1',
    inboxRef: { id: 'item-conf', generation: 1 },
  }), true);
  assert.equal(desktopNavigationTargetsEqual(confirmationNavigation, {
    type: 'schedule_confirmation',
    confirmationId: 'conf-2',
    controlSessionId: 'control-1',
    inboxRef: { id: 'item-conf', generation: 1 },
  }), false);
});

test('schedule confirmation foreground suppression and withdraw use the control session and inbox ref', () => {
  const { service, shown } = fixture();
  service.setWindowFocused(true);
  service.setContext({ visibleSessionId: 'control-1' });
  assert.equal(service.handleAttention(confirmationAttention), false);
  assert.equal(shown.length, 0);

  const removed: string[] = [];
  const visible = new NativeNotificationService({
    hostId: HOST_ID,
    supported: true,
    store: {
      load: () => ({ desktop: true, sound: false }),
      save: () => undefined,
    },
    refs: { loadRefs: () => [], saveRefs: () => undefined },
    delivery: {
      show: () => ({ close() {} }),
      remove(id) {
        removed.push(id);
        return true;
      },
    },
    onActivate: () => undefined,
  });
  visible.setWindowFocused(true);
  visible.setContext({ visibleSessionId: 'other-session' });
  assert.equal(visible.handleAttention(confirmationAttention), true);
  visible.applyAttentionControl({
    type: 'attention:control',
    items: [{ id: 'item-conf', generation: 1, revision: 1, read: false, terminal: true }],
  });
  assert.deepEqual(removed, [
    desktopNotificationOsId(HOST_ID, { kind: 'inbox', id: 'item-conf', generation: 1 }),
  ]);
  assert.deepEqual(visible.attentionLookupRefs(), []);
});

test('reclaimed schedule confirmation click uses the stored confirmation id and does not show again', () => {
  const record: DesktopAttentionRefRecord = {
    hostId: HOST_ID,
    osId: 'os-conf',
    notificationId: 'note-conf',
    id: 'item-conf',
    generation: 1,
    revision: 2,
    activation: {
      type: 'schedule_confirmation',
      confirmationId: 'conf-1',
      controlSessionId: 'control-1',
      sessionName: 'Control conversation',
      inboxRef: { id: 'item-conf', generation: 1 },
    },
  };
  const activated: unknown[] = [];
  let shows = 0;
  let click: (() => void) | undefined;
  const restored = new NativeNotificationService({
    hostId: HOST_ID,
    supported: true,
    store: {
      load: () => ({ desktop: true, sound: false }),
      save: () => undefined,
    },
    refs: { loadRefs: () => [record], saveRefs: () => undefined },
    delivery: {
      show() {
        shows += 1;
        return { close() {} };
      },
      reclaim(_id, callbacks) {
        click = callbacks.onClick;
        return { close() {} };
      },
    },
    onActivate: target => activated.push(target),
  });
  assert.equal(shows, 0);
  assert.ok(click);
  click();
  assert.deepEqual(activated, [confirmationNavigation]);

  const tainted = sanitizeAttentionRefs([{
    hostId: HOST_ID,
    osId: 'os-conf',
    notificationId: 'note-conf',
    id: 'item-conf',
    generation: 1,
    revision: 2,
    activation: {
      type: 'schedule_confirmation',
      confirmationId: 'conf-1',
      controlSessionId: 'control-1',
      inboxRef: { id: 'item-conf', generation: 1 },
      turn: 3,
    },
  }]);
  assert.equal(tainted[0]?.activation, undefined);
  let forgedClick: (() => void) | undefined;
  const forgedShows: number[] = [];
  const forged = new NativeNotificationService({
    hostId: HOST_ID,
    supported: true,
    store: {
      load: () => ({ desktop: true, sound: false }),
      save: () => undefined,
    },
    refs: { loadRefs: () => tainted, saveRefs: () => undefined },
    delivery: {
      show() {
        forgedShows.push(1);
        return { close() {} };
      },
      reclaim(_id, callbacks) {
        forgedClick = callbacks.onClick;
        return { close() {} };
      },
    },
    onActivate: target => activated.push(target),
  });
  assert.deepEqual(forgedShows, []);
  forgedClick?.();
  assert.deepEqual(activated, [confirmationNavigation]);
  void forged;
});

test('R-UI4: channel_entry target passes through click activation, ref persistence, and ack equality', () => {
  const { service, shown, activated } = fixture();
  service.setWindowFocused(false);
  service.setContext({ visibleSessionId: null, visibleSurfaces: [] });

  const threadMsg: AttentionMessage = {
    type: 'attention',
    id: 'gian:ch:thread-reply',
    session_id: 'bot-sess-1',
    turn: 1,
    kind: 'turn-completed',
    timestamp: 500,
    title: 'Planner',
    body: 'Turn complete',
    provider: 'claude',
    event: 'turn_complete',
    session_name: 'Planner',
    target: {
      type: 'channel_entry',
      channel_id: 'ch-1',
      epoch: 'ep-1',
      root_id: 'root-1',
      entry_id: 'reply-9',
    },
  };

  assert.equal(service.handleAttention(threadMsg), true);
  assert.equal(shown.length, 1);
  shown[0]!.callbacks.onClick();
  assert.equal(activated.length, 1);
  assert.deepEqual(activated[0], {
    type: 'session',
    sessionId: 'bot-sess-1',
    turn: 1,
    kind: 'turn-completed',
    event: 'turn_complete',
    sessionName: 'Planner',
    target: {
      type: 'channel_entry',
      channel_id: 'ch-1',
      epoch: 'ep-1',
      root_id: 'root-1',
      entry_id: 'reply-9',
    },
  });

  // Ack equality distinguishes different entries / thread roots on the same bot session.
  const nav = activated[0]!;
  assert.equal(desktopNavigationTargetsEqual(nav, nav), true);
  assert.equal(desktopNavigationTargetsEqual(nav, {
    ...nav,
    target: {
      type: 'channel_entry',
      channel_id: 'ch-1',
      epoch: 'ep-1',
      root_id: 'root-1',
      entry_id: 'reply-other',
    },
  }), false);

  // Persisted/sanitized ref preserves valid channel_entry targets and drops malformed ones.
  const validRefs = sanitizeAttentionRefs([{
    hostId: HOST_ID,
    osId: 'os-ch-1',
    notificationId: 'note-ch-1',
    id: 'inbox-ch-1',
    generation: 1,
    revision: 1,
    activation: {
      type: 'session',
      sessionId: 'bot-sess-1',
      turn: 1,
      kind: 'turn-completed',
      event: 'turn_complete',
      sessionName: 'Planner',
      inboxRef: { id: 'inbox-ch-1', generation: 1 },
      target: {
        type: 'channel_entry',
        channel_id: 'ch-1',
        epoch: 'ep-1',
        root_id: null,
        entry_id: 'post-1',
      },
    },
  }]);
  assert.equal(validRefs.length, 1);
  assert.deepEqual(
    validRefs[0]!.activation?.type === 'session' ? validRefs[0]!.activation.target : undefined,
    {
      type: 'channel_entry',
      channel_id: 'ch-1',
      epoch: 'ep-1',
      root_id: null,
      entry_id: 'post-1',
    },
  );
});

test('R-UI4: VisibleNotificationSurface suppresses exact conversation/thread/session without stale activeSessionId', () => {
  const topPost: AttentionMessage = {
    type: 'attention',
    id: 'gian:ch:top',
    session_id: 'bot-sess-1',
    turn: 1,
    kind: 'turn-completed',
    timestamp: 600,
    title: 'Planner',
    body: 'Turn complete',
    provider: 'claude',
    event: 'turn_complete',
    session_name: 'Planner',
    target: {
      type: 'channel_entry',
      channel_id: 'ch-dm-1',
      epoch: 'ep-1',
      root_id: null,
      entry_id: 'post-1',
    },
  };
  const threadReply: AttentionMessage = {
    ...topPost,
    id: 'gian:ch:reply',
    target: {
      type: 'channel_entry',
      channel_id: 'ch-dm-1',
      epoch: 'ep-1',
      root_id: 'root-A',
      entry_id: 'reply-1',
    },
  };
  const workerApproval: AttentionMessage = {
    type: 'attention',
    id: 'gian:worker:perm',
    session_id: 'worker-sess-1',
    turn: 2,
    kind: 'approval',
    timestamp: 601,
    title: 'Worker',
    body: 'Approval needed',
    provider: 'codex',
    event: 'approval_needed',
    session_name: 'Worker',
    target: {
      type: 'session',
      session_id: 'worker-sess-1',
      turn: 2,
      interaction_id: 'perm-1',
    },
  };

  // Viewing ch-dm-1 with no thread open: suppresses topPost, does NOT suppress threadReply or workerApproval.
  assert.equal(attentionMatchesVisibleSurface(topPost, {
    windowFocused: true,
    visibleSessionId: 'stale-session-id',
    visibleSurfaces: [{ kind: 'conversation', channelId: 'ch-dm-1', threadRootId: null }],
  }), true);
  assert.equal(attentionMatchesVisibleSurface(threadReply, {
    windowFocused: true,
    visibleSessionId: 'bot-sess-1',
    visibleSurfaces: [{ kind: 'conversation', channelId: 'ch-dm-1', threadRootId: null }],
  }), false);
  assert.equal(attentionMatchesVisibleSurface(workerApproval, {
    windowFocused: true,
    visibleSessionId: 'worker-sess-1', // stale! visibleSurfaces is authoritative
    visibleSurfaces: [{ kind: 'conversation', channelId: 'ch-dm-1', threadRootId: null }],
  }), false);

  // Viewing ch-dm-1 with root-A open beside it: suppresses both topPost and root-A threadReply, not root-B.
  const beside = { windowFocused: true, visibleSessionId: null, visibleSurfaces: [
    { kind: 'conversation' as const, channelId: 'ch-dm-1', threadRootId: null },
    { kind: 'conversation' as const, channelId: 'ch-dm-1', threadRootId: 'root-A' },
  ] };
  assert.equal(attentionMatchesVisibleSurface(topPost, beside), true);
  assert.equal(attentionMatchesVisibleSurface(threadReply, beside), true);
  // v0.8.5: on a narrow page the thread covers its conversation, whose posts nobody sees.
  const over = { ...beside, visibleSurfaces: beside.visibleSurfaces.slice(1) };
  assert.equal(attentionMatchesVisibleSurface(topPost, over), false);
  assert.equal(attentionMatchesVisibleSurface(threadReply, over), true);
  assert.equal(attentionMatchesVisibleSurface(threadReply, {
    windowFocused: true,
    visibleSessionId: null,
    visibleSurfaces: [{ kind: 'conversation', channelId: 'ch-dm-1', threadRootId: 'root-B' }],
  }), false);

  // Viewing worker-sess-1 directly suppresses workerApproval.
  assert.equal(attentionMatchesVisibleSurface(workerApproval, {
    windowFocused: true,
    visibleSessionId: null,
    visibleSurfaces: [{ kind: 'session', sessionId: 'worker-sess-1' }],
  }), true);

  // End-to-end through NativeNotificationService.setContext({ visibleSurfaces }).
  const { service, shown } = fixture();
  service.setWindowFocused(true);
  service.setContext({
    visibleSessionId: 'bot-sess-1',
    visibleSurfaces: [{ kind: 'conversation', channelId: 'ch-dm-1', threadRootId: null }, { kind: 'conversation', channelId: 'ch-dm-1', threadRootId: 'root-B' }],
  });
  // root-A reply is NOT suppressed because root-B (not root-A) is open.
  assert.equal(service.handleAttention(threadReply), true);
  assert.equal(shown.length, 1);
  // top-level post in ch-dm-1 IS suppressed because ch-dm-1 is visible.
  assert.equal(service.handleAttention(topPost), false);
  assert.equal(shown.length, 1);
});

test('R-UI4: desktop main IPC set-context forwards visibleSurfaces and suppresses by conversation + open thread', () => {
  // Verify main.ts delegates desktop:notifications:set-context to desktopNotificationContextFromIpc.
  const mainSource = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8');
  assert.match(
    mainSource,
    /gianIpc\.handle\('desktop:notifications:set-context'[\s\S]*?notificationService\?\.setContext\(desktopNotificationContextFromIpc\(record\), gian\.id\)/,
  );

  const forwarded = desktopNotificationContextFromIpc({
    visibleSessionId: 'stale-bot-session',
    visibleSurfaces: [
      { kind: 'conversation', channelId: 'ch-dm-9', threadRootId: 'root-open' },
    ],
    locale: 'en',
  });
  assert.deepEqual(forwarded, {
    visibleSessionId: 'stale-bot-session',
    visibleSurfaces: [
      { kind: 'conversation', channelId: 'ch-dm-9', threadRootId: 'root-open' },
    ],
    locale: 'en',
  });

  const { service, shown } = fixture();
  service.setWindowFocused(true);
  service.setContext(forwarded);

  const openThreadReply: AttentionMessage = {
    type: 'attention',
    id: 'gian:ch:ipc-open-thread',
    session_id: 'bot-sess-9',
    turn: 1,
    kind: 'turn-completed',
    timestamp: 700,
    title: 'Planner',
    body: 'Turn complete',
    provider: 'claude',
    event: 'turn_complete',
    session_name: 'Planner',
    target: {
      type: 'channel_entry',
      channel_id: 'ch-dm-9',
      epoch: 'ep-9',
      root_id: 'root-open',
      entry_id: 'reply-open-1',
    },
  };
  const otherThreadReply: AttentionMessage = {
    ...openThreadReply,
    id: 'gian:ch:ipc-other-thread',
    target: {
      type: 'channel_entry',
      channel_id: 'ch-dm-9',
      epoch: 'ep-9',
      root_id: 'root-closed',
      entry_id: 'reply-closed-1',
    },
  };
  const staleSessionNotice: AttentionMessage = {
    ...openThreadReply,
    id: 'gian:sess:stale',
    session_id: 'stale-bot-session',
    target: {
      type: 'session',
      session_id: 'stale-bot-session',
      turn: 1,
      interaction_id: null,
    },
  };

  // Matching conversation + open thread is suppressed; another thread and stale visibleSessionId are NOT suppressed.
  assert.equal(service.handleAttention(openThreadReply), false);
  assert.equal(service.handleAttention(otherThreadReply), true);
  assert.equal(service.handleAttention(staleSessionNotice), true);
  assert.equal(shown.length, 2);

  // Clearing visibility with empty visibleSurfaces stops suppressing ch-dm-9.
  service.setContext(desktopNotificationContextFromIpc({
    visibleSessionId: null,
    visibleSurfaces: [],
  }));
  const nextReply: AttentionMessage = {
    ...openThreadReply,
    id: 'gian:ch:ipc-after-clear',
    target: {
      type: 'channel_entry',
      channel_id: 'ch-dm-9',
      epoch: 'ep-9',
      root_id: 'root-open',
      entry_id: 'reply-open-2',
    },
  };
  assert.equal(service.handleAttention(nextReply), true);
  assert.equal(shown.length, 3);
});

test('R-UI4: persisted channel_entry thread target survives sanitizeAttentionRefs and reclaim restart click', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gian-native-reclaim-ch-'));
  try {
    const prefStore = new FileDesktopNotificationPreferenceStore(join(dir, 'prefs.json'), HOST_ID);
    prefStore.save({ desktop: true, sound: false });
    const osId = desktopNotificationOsId(HOST_ID, { kind: 'inbox', id: 'inbox-thread-1', generation: 1 });
    prefStore.saveRefs([{
      hostId: HOST_ID,
      osId,
      notificationId: 'note-thread-1',
      id: 'inbox-thread-1',
      generation: 1,
      revision: 2,
      activation: {
        type: 'session',
        sessionId: 'bot-sess-1',
        turn: 3,
        kind: 'turn-completed',
        event: 'turn_complete',
        sessionName: 'Planner',
        inboxRef: { id: 'inbox-thread-1', generation: 1 },
        target: {
          type: 'channel_entry',
          channel_id: 'ch-dm-1',
          epoch: 'ep-1',
          root_id: 'root-42',
          entry_id: 'reply-99',
        },
      },
    }]);

    // Malformed channel_entry (extra field) is dropped without crashing.
    const sanitizedMalformed = sanitizeAttentionRefs([{
      hostId: HOST_ID,
      osId: 'os-bad',
      notificationId: 'note-bad',
      id: 'inbox-bad',
      generation: 1,
      revision: 1,
      activation: {
        type: 'session',
        sessionId: 'bot-sess-1',
        turn: 1,
        kind: 'turn-completed',
        inboxRef: { id: 'inbox-bad', generation: 1 },
        target: {
          type: 'channel_entry',
          channel_id: 'ch-dm-1',
          epoch: 'ep-1',
          root_id: 'root-42',
          entry_id: 'reply-99',
          injected: true,
        },
      },
    }]);
    assert.equal(
      sanitizedMalformed[0]!.activation?.type === 'session'
        ? sanitizedMalformed[0]!.activation.target
        : 'unexpected',
      undefined,
    );

    let reclaimClick: (() => void) | null = null;
    const activated: DesktopNotificationTarget[] = [];
    const reclaimedService = new NativeNotificationService({
      hostId: HOST_ID,
      supported: true,
      store: prefStore,
      refs: prefStore,
      delivery: {
        show: () => ({}),
        remove: () => true,
        reclaim: (id, callbacks) => {
          if (id === osId) {
            reclaimClick = callbacks.onClick;
            return {};
          }
          return null;
        },
      },
      onActivate: target => activated.push(target),
    });
    assert.ok(reclaimClick);
    (reclaimClick as () => void)();
    assert.equal(activated.length, 1);
    assert.deepEqual(activated[0], {
      type: 'session',
      sessionId: 'bot-sess-1',
      turn: 3,
      kind: 'turn-completed',
      event: 'turn_complete',
      sessionName: 'Planner',
      inboxRef: { id: 'inbox-thread-1', generation: 1 },
      target: {
        type: 'channel_entry',
        channel_id: 'ch-dm-1',
        epoch: 'ep-1',
        root_id: 'root-42',
        entry_id: 'reply-99',
      },
    });
    // Ack equality rejects session target without channel_entry vs one with channel_entry symmetrically.
    const withoutTarget: DesktopNotificationTarget = {
      type: 'session',
      sessionId: 'bot-sess-1',
      turn: 3,
      kind: 'turn-completed',
      inboxRef: { id: 'inbox-thread-1', generation: 1 },
    };
    assert.equal(desktopNavigationTargetsEqual(withoutTarget, activated[0]), false);
    assert.equal(desktopNavigationTargetsEqual(activated[0]!, withoutTarget), false);
    reclaimedService.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bot DM turn_complete without inbox_ref survives restart and opens DM or exact thread', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gian-native-dm-restart-'));
  try {
    const prefsPath = join(dir, 'notification-preferences.json');
    const store1 = new FileDesktopNotificationPreferenceStore(prefsPath, HOST_ID);
    store1.save({ desktop: true, sound: false });

    const shownOsIds: string[] = [];
    const service1 = new NativeNotificationService({
      hostId: HOST_ID,
      supported: true,
      store: store1,
      refs: store1,
      delivery: {
        show(payload, callbacks) {
          shownOsIds.push(payload.id);
          // Simulate Electron firing `close` when `handle.close()` runs on shutdown.
          return { close() { callbacks.onClose(); } };
        },
        remove: () => true,
      },
      onActivate: () => undefined,
    });
    service1.setWindowFocused(false);
    service1.setContext({ visibleSessionId: null, visibleSurfaces: [] });

    const topDmMsg: AttentionMessage = {
      type: 'attention',
      id: 'gian:dm:top-1',
      session_id: 'bot-sess-1',
      turn: 1,
      kind: 'turn-completed',
      timestamp: 800,
      title: 'Planner',
      body: 'Turn complete',
      provider: 'claude',
      event: 'turn_complete',
      session_name: 'Planner',
      target: {
        type: 'channel_entry',
        channel_id: 'ch-dm-1',
        epoch: 'ep-1',
        root_id: null,
        entry_id: 'post-top-1',
      },
    };
    const threadDmMsg: AttentionMessage = {
      type: 'attention',
      id: 'gian:dm:thread-1',
      session_id: 'bot-sess-1',
      turn: 2,
      kind: 'turn-completed',
      timestamp: 801,
      title: 'Planner',
      body: 'Turn complete',
      provider: 'claude',
      event: 'turn_complete',
      session_name: 'Planner',
      target: {
        type: 'channel_entry',
        channel_id: 'ch-dm-1',
        epoch: 'ep-1',
        root_id: 'root-42',
        entry_id: 'reply-9',
      },
    };

    assert.equal(service1.handleAttention(topDmMsg), true);
    assert.equal(service1.handleAttention(threadDmMsg), true);
    assert.equal(shownOsIds.length, 2);
    // Non-inbox DM completions must NOT enter the Inbox lookup/withdrawal registry.
    assert.deepEqual(service1.attentionLookupRefs(), []);
    assert.equal(store1.loadRefs().length, 0);
    assert.equal(store1.loadChannelActivations().length, 2);

    // Shutdown closes active handles (firing onClose) but must preserve persisted records.
    service1.close();
    assert.equal(store1.loadChannelActivations().length, 2);

    // Restart: new store & service reclaim both OS notifications without calling show().
    const store2 = new FileDesktopNotificationPreferenceStore(prefsPath, HOST_ID);
    const reclaimedClicks = new Map<string, () => void>();
    const removedOsIds: string[] = [];
    const activated: DesktopNotificationTarget[] = [];
    let restartShows = 0;

    const service2 = new NativeNotificationService({
      hostId: HOST_ID,
      supported: true,
      store: store2,
      refs: store2,
      delivery: {
        show() {
          restartShows += 1;
          return {};
        },
        remove(id) {
          removedOsIds.push(id);
          return true;
        },
        async reclaim(id, callbacks) {
          reclaimedClicks.set(id, callbacks.onClick);
          return { close() {} };
        },
      },
      onActivate: target => activated.push(target),
    });
    await Promise.resolve();
    await Promise.resolve();

    assert.equal(restartShows, 0);
    assert.deepEqual(service2.attentionLookupRefs(), []);
    const [topOsId, threadOsId] = shownOsIds as [string, string];
    assert.ok(reclaimedClicks.has(topOsId));
    assert.ok(reclaimedClicks.has(threadOsId));

    // Clicking the thread reply opens the bot DM at the exact thread without Inbox mark-read.
    reclaimedClicks.get(threadOsId)!();
    assert.equal(activated.length, 1);
    assert.deepEqual(activated[0], {
      type: 'session',
      sessionId: 'bot-sess-1',
      turn: 2,
      kind: 'turn-completed',
      event: 'turn_complete',
      sessionName: 'Planner',
      target: {
        type: 'channel_entry',
        channel_id: 'ch-dm-1',
        epoch: 'ep-1',
        root_id: 'root-42',
        entry_id: 'reply-9',
      },
    });
    assert.equal(deliveredInboxRead(activated[0]!, activated[0]!), null);
    assert.deepEqual(removedOsIds, [threadOsId]);
    assert.deepEqual(
      store2.loadChannelActivations().map(r => r.osId),
      [topOsId],
    );

    // Clicking the top-level DM notification opens the bot DM at the top-level post.
    reclaimedClicks.get(topOsId)!();
    assert.equal(activated.length, 2);
    assert.deepEqual(activated[1], {
      type: 'session',
      sessionId: 'bot-sess-1',
      turn: 1,
      kind: 'turn-completed',
      event: 'turn_complete',
      sessionName: 'Planner',
      target: {
        type: 'channel_entry',
        channel_id: 'ch-dm-1',
        epoch: 'ep-1',
        root_id: null,
        entry_id: 'post-top-1',
      },
    });
    assert.equal(deliveredInboxRead(activated[1]!, activated[1]!), null);
    assert.deepEqual(removedOsIds, [threadOsId, topOsId]);
    assert.deepEqual(store2.loadChannelActivations(), []);

    service2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('non-inbox channel_entry persistence prunes dismissed entries on reclaim, isolates hosts, and sanitizes records', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gian-native-dm-prune-'));
  try {
    const prefsPath = join(dir, 'notification-preferences.json');
    const hostAStore = new FileDesktopNotificationPreferenceStore(prefsPath, HOST_ID);
    const hostBStore = new FileDesktopNotificationPreferenceStore(prefsPath, 'host-b');
    hostAStore.save({ desktop: true, sound: false });

    const osA = desktopNotificationOsId(HOST_ID, { kind: 'attention', notificationId: 'dm-dismissed-a' });
    const osB = desktopNotificationOsId('host-b', { kind: 'attention', notificationId: 'dm-live-b' });
    hostAStore.saveChannelActivations([{
      hostId: HOST_ID,
      osId: osA,
      notificationId: 'dm-dismissed-a',
      sessionId: 'bot-a',
      turn: 1,
      kind: 'turn-completed',
      event: 'turn_complete',
      sessionName: 'Bot A',
      target: {
        type: 'channel_entry',
        channel_id: 'ch-a',
        epoch: 'ep-a',
        root_id: null,
        entry_id: 'entry-a',
      },
    }]);
    hostBStore.saveChannelActivations([{
      hostId: 'host-b',
      osId: osB,
      notificationId: 'dm-live-b',
      sessionId: 'bot-b',
      turn: 1,
      kind: 'turn-completed',
      event: 'turn_complete',
      sessionName: 'Bot B',
      target: {
        type: 'channel_entry',
        channel_id: 'ch-b',
        epoch: 'ep-b',
        root_id: 'root-b',
        entry_id: 'entry-b',
      },
    }]);

    // Unrelated preference/locale/ref writes must preserve channelActivations for both hosts.
    hostAStore.save({ desktop: true, sound: true });
    hostAStore.saveLocale('en');
    hostAStore.saveRefs([]);
    assert.equal(hostAStore.loadChannelActivations().length, 1);
    assert.equal(hostBStore.loadChannelActivations().length, 1);

    // Reclaim returning null prunes only host-a's dismissed notification, leaving host-b intact.
    const reclaimedIds: string[] = [];
    const serviceA = new NativeNotificationService({
      hostId: HOST_ID,
      supported: true,
      store: hostAStore,
      refs: hostAStore,
      delivery: {
        show: () => ({}),
        async reclaim(id) {
          reclaimedIds.push(id);
          return null;
        },
      },
      onActivate: () => undefined,
    });
    await Promise.resolve();
    await Promise.resolve();

    assert.deepEqual(reclaimedIds, [osA]);
    assert.deepEqual(hostAStore.loadChannelActivations(), []);
    assert.deepEqual(hostBStore.loadChannelActivations().map(r => r.osId), [osB]);
    serviceA.close();

    // Malformed records (non-channel_entry target or extra keys) are rejected.
    const sanitized = sanitizeChannelActivations([
      {
        hostId: HOST_ID,
        osId: osA,
        notificationId: 'n1',
        sessionId: 's1',
        turn: 1,
        kind: 'turn-completed',
        target: { type: 'session', session_id: 's1', turn: 1, interaction_id: null },
      },
      {
        hostId: HOST_ID,
        osId: osA,
        notificationId: 'n2',
        sessionId: 's1',
        turn: 1,
        kind: 'turn-completed',
        inboxRef: { id: 'fake', generation: 1 },
        target: { type: 'channel_entry', channel_id: 'c1', epoch: 'e1', root_id: null, entry_id: 'p1' },
      },
    ]);
    assert.deepEqual(sanitized, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('coalesces sequential channel_entry notifications per conversation/thread/sender within the burst window', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gian-native-burst-'));
  try {
    let clock = 1_000;
    const shown: Array<{
      id: string;
      payload: NativeNotificationPayload;
      callbacks: Parameters<NativeNotificationDelivery['show']>[1];
      closed: boolean;
    }> = [];
    const activated: DesktopNotificationTarget[] = [];
    const store = new FileDesktopNotificationPreferenceStore(join(dir, 'prefs.json'), HOST_ID);
    store.save({ desktop: true, sound: true });
    const service = new NativeNotificationService({
      hostId: HOST_ID,
      supported: true,
      store,
      refs: store,
      now: () => clock,
      burstWindowMs: 6_000,
      delivery: {
        show(payload, callbacks) {
          const entry = { id: payload.id, payload, callbacks, closed: false };
          shown.push(entry);
          return { close: () => { entry.closed = true; } };
        },
      },
      onActivate: target => activated.push(target),
    });
    service.setWindowFocused(false);
    service.setContext({ visibleSessionId: null, visibleSurfaces: [] });

    const dmMsg = (
      entryId: string,
      overrides: Partial<Extract<AttentionMessage, { turn: number }>> = {},
      targetOverrides: Partial<{ channel_id: string; root_id: string | null }> = {},
    ): AttentionMessage => ({
      type: 'attention',
      id: `gian:dm:${entryId}`,
      session_id: 'bot-a',
      turn: 1,
      kind: 'turn-completed',
      timestamp: clock,
      title: 'Planner',
      body: 'Turn complete',
      provider: 'claude',
      event: 'turn_complete',
      session_name: 'Planner',
      target: {
        type: 'channel_entry',
        channel_id: targetOverrides.channel_id ?? 'ch-1',
        epoch: 'ep-1',
        root_id: targetOverrides.root_id !== undefined ? targetOverrides.root_id : null,
        entry_id: entryId,
      },
      ...overrides,
    });

    // 1. First message notifies immediately with sound and original copy.
    assert.equal(service.handleAttention(dmMsg('e1')), true);
    const firstOsId = shown[0]!.payload.id;
    assert.equal(shown[0]!.payload.silent, false);
    assert.equal(shown[0]!.payload.body, 'Turn complete');
    assert.equal(shown[0]!.payload.title, 'Planner');

    // Duplicate message id is ignored and does not bump the burst count.
    clock += 500;
    assert.equal(service.handleAttention(dmMsg('e1')), false);
    assert.equal(shown.length, 1);

    // 2. Second message within window silently replaces the same OS notification id.
    clock += 1_500;
    assert.equal(service.handleAttention(dmMsg('e2', { turn: 2 })), true);
    assert.equal(shown.length, 2);
    assert.equal(shown[1]!.payload.id, firstOsId);
    assert.equal(shown[1]!.payload.silent, true);
    assert.equal(shown[1]!.payload.body, '2 new messages');
    assert.equal(store.loadChannelActivations().length, 1);

    // Stale close callback from the replaced first handle must not clear burst or persisted activation.
    shown[0]!.callbacks.onClose();
    assert.equal(store.loadChannelActivations().length, 1);

    // 3. Third message within the sliding window increments to 3 new messages, still silent.
    clock += 4_000; // 4s after e2 (< 6s), even though 6s after e1
    assert.equal(service.handleAttention(dmMsg('e3', { turn: 3 })), true);
    assert.equal(shown.length, 3);
    assert.equal(shown[2]!.payload.id, firstOsId);
    assert.equal(shown[2]!.payload.silent, true);
    assert.equal(shown[2]!.payload.body, '3 new messages');

    // 4. Different conversation, thread, sender, and urgent alerts notify independently with sound.
    clock += 1_000;
    assert.equal(service.handleAttention(dmMsg('other-ch', {}, { channel_id: 'ch-2' })), true);
    assert.notEqual(shown.at(-1)!.payload.id, firstOsId);
    assert.equal(shown.at(-1)!.payload.silent, false);
    assert.equal(shown.at(-1)!.payload.body, 'Turn complete');

    assert.equal(service.handleAttention(dmMsg('other-thread', {}, { root_id: 'root-9' })), true);
    assert.notEqual(shown.at(-1)!.payload.id, firstOsId);
    assert.equal(shown.at(-1)!.payload.silent, false);

    assert.equal(service.handleAttention(dmMsg('other-bot', { session_id: 'bot-b', title: 'Reviewer', session_name: 'Reviewer' })), true);
    assert.notEqual(shown.at(-1)!.payload.id, firstOsId);
    assert.equal(shown.at(-1)!.payload.silent, false);

    assert.equal(service.handleAttention(dmMsg('urgent-ask', {
      kind: 'question',
      event: 'answer_needed',
      body: 'Answer needed',
      inbox_ref: { id: 'inbox-ask', generation: 1 },
    })), true);
    assert.notEqual(shown.at(-1)!.payload.id, firstOsId);
    assert.equal(shown.at(-1)!.payload.silent, false);
    assert.equal(shown.at(-1)!.payload.body, 'Answer needed');

    // Clicking the coalesced notification navigates to the latest entry (e3) and clears the burst.
    shown[2]!.callbacks.onClick();
    assert.equal(activated.length, 1);
    const activeTarget = activated[0]!;
    assert.equal(activeTarget.type, 'session');
    if (activeTarget.type === 'session') {
      assert.equal(activeTarget.target?.type, 'channel_entry');
      if (activeTarget.target?.type === 'channel_entry') {
        assert.equal(activeTarget.target.entry_id, 'e3');
      }
    }

    // Because e3 was clicked, the next message starts fresh even within the window.
    clock += 500;
    assert.equal(service.handleAttention(dmMsg('e4', { turn: 4 })), true);
    const fourthOsId = shown.at(-1)!.payload.id;
    assert.notEqual(fourthOsId, firstOsId);
    assert.equal(shown.at(-1)!.payload.silent, false);
    assert.equal(shown.at(-1)!.payload.body, 'Turn complete');

    // 5. After the window expires, the next message starts a fresh burst with sound and a new id.
    clock += 6_000;
    assert.equal(service.handleAttention(dmMsg('e5', { turn: 5 })), true);
    assert.notEqual(shown.at(-1)!.payload.id, fourthOsId);
    assert.equal(shown.at(-1)!.payload.silent, false);
    assert.equal(shown.at(-1)!.payload.body, 'Turn complete');

    // 6. Session-targeted completions also coalesce per session_id.
    const sessionMsg = (id: string, sessionId: string, turn: number): AttentionMessage => ({
      type: 'attention',
      id,
      session_id: sessionId,
      turn,
      kind: 'turn-completed',
      timestamp: clock,
      title: 'Bot',
      body: 'Turn complete',
      provider: 'claude',
      event: 'turn_complete',
      session_name: 'Bot',
      target: { type: 'session', session_id: sessionId, turn, interaction_id: null },
    });
    assert.equal(service.handleAttention(sessionMsg('s-1', 'sess-a', 1)), true);
    const sessOsId = shown.at(-1)!.payload.id;
    assert.equal(shown.at(-1)!.payload.silent, false);
    clock += 1_000;
    assert.equal(service.handleAttention(sessionMsg('s-2', 'sess-a', 2)), true);
    assert.equal(shown.at(-1)!.payload.id, sessOsId);
    assert.equal(shown.at(-1)!.payload.silent, true);
    assert.equal(shown.at(-1)!.payload.body, '2 new messages');
    assert.equal(service.handleAttention(sessionMsg('s-other', 'sess-b', 1)), true);
    assert.notEqual(shown.at(-1)!.payload.id, sessOsId);
    assert.equal(shown.at(-1)!.payload.silent, false);

    // 7. Visible-surface suppression does not start a burst cooldown.
    service.setWindowFocused(true);
    service.setContext({
      visibleSessionId: null,
      visibleSurfaces: [{ kind: 'conversation', channelId: 'ch-vis', threadRootId: null }],
    });
    assert.equal(service.handleAttention(dmMsg('vis-1', {}, { channel_id: 'ch-vis' })), false);
    service.setWindowFocused(false);
    clock += 1_000;
    assert.equal(service.handleAttention(dmMsg('vis-2', {}, { channel_id: 'ch-vis' })), true);
    assert.equal(shown.at(-1)!.payload.silent, false);
    assert.equal(shown.at(-1)!.payload.body, 'Turn complete');

    // Only non-superseded handles remain active on close (e1/e2 were replaced by e3, s-1 by s-2).
    service.close();
    assert.equal(shown[0]!.closed, false);
    assert.equal(shown[1]!.closed, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// v0.8.8: several windows. Only the one with the focus shows the owner anything.
describe('several windows', () => {
  const shows = (sessionId: string) => ({ visibleSessionId: null, visibleSurfaces: [{ kind: 'session', sessionId }] });
  const about = (sessionId: string, id = `about ${sessionId}`): AttentionMessage => ({ ...attention, id, session_id: sessionId } as AttentionMessage);
  /** None of them has the focus, and no page has spoken yet. */
  function open(...ids: string[]) {
    const { service, shown } = fixture(undefined, false);
    for (const id of ids) service.resetContext(id);
    return { service, shown: () => shown.length };
  }

  it('keep quiet about what the window with the focus shows, and only about that', () => {
    const { service, shown } = open('a', 'b');
    service.setContext(shows('one'), 'a');
    service.setContext(shows('two'), 'b');
    service.setWindowFocused(true, 'b');
    assert.equal(service.handleAttention(about('two')), false);
    assert.equal(service.handleAttention(about('one')), true, 'it is in a window behind');
    service.setWindowFocused(false, 'b');
    service.setWindowFocused(true, 'a');
    assert.equal(service.handleAttention(about('one', 'one again')), false);
    assert.equal(service.handleAttention(about('two', 'two again')), true);
    service.setWindowFocused(false, 'a');
    assert.equal(service.handleAttention(about('one', 'while away')), true);
    assert.equal(shown(), 3);
  });

  it('wait for the page of the window with the focus, not for another one', () => {
    const { service, shown } = open('a', 'b');
    service.setContext(shows('one'), 'a');
    service.setWindowFocused(true, 'b');
    assert.equal(service.handleAttention(about('two')), false);
    assert.equal(service.handleAttention(about('three')), false);
    assert.equal(shown(), 0, 'b may be showing it');
    service.setContext(shows('two'), 'b');
    assert.equal(shown(), 1, 'three');
    service.resetContext('a');
    assert.equal(service.handleAttention(about('four')), true, 'a loads its page again, behind b');
  });

  it('go on when the focus moves to a window that has spoken', () => {
    const { service, shown } = open('a', 'b');
    service.setContext(shows('one'), 'a');
    service.setWindowFocused(true, 'b');
    service.handleAttention(about('one'));
    service.handleAttention(about('two'));
    assert.equal(shown(), 0);
    service.setWindowFocused(false, 'b');
    service.setWindowFocused(true, 'a');
    assert.equal(shown(), 2, 'nobody had the focus in between, so nobody saw either');
  });

  it('forget a window that closes', () => {
    const { service, shown } = open('a', 'b');
    service.setContext(shows('one'), 'a');
    service.setContext(shows('two'), 'b');
    service.setWindowFocused(true, 'b');
    service.forgetWindow('b');
    assert.equal(service.handleAttention(about('two')), true);
    service.forgetWindow('a');
    assert.equal(service.handleAttention(about('one')), true, 'the app lives on without a window');
    assert.equal(shown(), 2);
  });

  it('let nothing wait for a window that closes before its page has spoken', () => {
    const { service, shown } = open('a');
    assert.equal(service.handleAttention(about('one')), false);
    service.forgetWindow('a');
    assert.equal(shown(), 1);
    service.resetContext('b');
    assert.equal(service.handleAttention(about('two')), false, 'the next window waits again');
    service.setContext(shows('two'), 'b');
    assert.equal(shown(), 2, 'it is behind other apps');
  });

  it('wait until the first page of the app has spoken', () => {
    const { service, shown } = open();
    assert.equal(service.handleAttention(about('one')), false, 'there is no window yet');
    service.resetContext('a');
    service.resetContext('b');
    assert.equal(shown(), 0);
    service.setContext(shows('one'), 'a');
    assert.equal(shown(), 1);
  });
});
