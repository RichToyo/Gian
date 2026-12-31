import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { isAttentionMessage, messageRefId, type AttentionMessage, type MessageAttentionMessage } from '@gian/shared';
import {
  DEFAULT_DESKTOP_NOTIFICATION_PREFERENCES,
  FileDesktopNotificationPreferenceStore,
  NativeNotificationService,
  formatNativeAttention,
  type NativeNotificationDelivery,
  type NativeNotificationPayload,
} from '../src/native-notifications.js';

const HOST = 'host-a';

/** The Mac's part as a list: `center` is what would be on the screen. */
function mac(o: { path?: string; desktop?: boolean } = {}) {
  const center = new Map<string, NativeNotificationPayload>();
  const callbacks = new Map<string, Parameters<NativeNotificationDelivery['show']>[1]>();
  const shows: NativeNotificationPayload[] = [], opened: unknown[] = [];
  let clock = 1_000, later: Array<() => void> = [];
  const file = o.path ? new FileDesktopNotificationPreferenceStore(o.path, HOST) : undefined;
  const make = (): NativeNotificationService => new NativeNotificationService({
    hostId: HOST,
    supported: true,
    store: { load: () => ({ ...DEFAULT_DESKTOP_NOTIFICATION_PREFERENCES, desktop: o.desktop ?? true, sound: true }), save: () => undefined },
    ...(file ? { refs: file } : {}),
    delivery: {
      show(payload, on) {
        shows.push(payload);
        center.set(payload.id, payload);
        callbacks.set(payload.id, on);
        return { close: () => center.delete(payload.id) };
      },
      remove: id => { center.delete(id); return true; },
      ...(file ? { reclaim: (id, on) => { callbacks.set(id, on); return center.has(id) ? { close: () => center.delete(id) } : null; } } : {}),
    },
    now: () => clock,
    format: formatNativeAttention,
    scheduleRedraw: run => { later.push(run); return () => { later = later.filter(item => item !== run); }; },
    onActivate: target => opened.push(target),
  });
  let service = make();
  const ready = (): void => { service.setWindowFocused(false); service.setContext({ visibleSessionId: null }); };
  ready();
  return {
    shows, opened, center,
    get service() { return service; },
    lines: () => [...center.values()].map(item => `${item.title}: ${item.body}`),
    wait: (ms: number) => { clock += ms; },
    redraw: () => { const due = later; later = []; for (const run of due) run(); },
    click: (id = [...center.keys()].at(-1)!) => callbacks.get(id)!.onClick(),
    // The app ends without a goodbye: what is on the screen stays there.
    restart: () => { service = make(); ready(); },
  };
}

const message = (n: number, more: Partial<MessageAttentionMessage> & { root?: string | null; channel?: string } = {}): MessageAttentionMessage => {
  const { root = null, channel = 'dm-1', ...rest } = more;
  return {
    type: 'attention', id: `gian:message:${channel}:${root ?? ''}:${n}`, kind: 'message', event: 'direct_message', timestamp: n,
    title: 'Morgan', body: `Message ${n}`, conversation: 'Morgan',
    target: { type: 'channel_entry', channel_id: channel, epoch: '1', root_id: root, entry_id: `m${n}` },
    inbox_ref: { id: messageRefId(channel, root), generation: n },
    ...rest,
  };
};
const control = (id: string, generation: number, more: { read?: boolean; terminal?: boolean } = { read: true }) => ({
  type: 'attention:control' as const,
  items: [{ id, generation, revision: 0, read: more.read ?? false, terminal: more.terminal ?? false }],
});

const turn: AttentionMessage = { type: 'attention', id: 't1', session_id: 's1', turn: 2, kind: 'turn-completed', timestamp: 1, title: 'Build', body: 'Turn complete', provider: 'codex', event: 'turn_complete', session_name: 'Build', target: { type: 'session', session_id: 's1', turn: 2 } };

test('a message is shown with its words, and a click leads to exactly it', () => {
  const m = mac(), one = message(7, { root: 'm3', channel: 'c-build', title: 'Robin replied in #build', conversation: '#build' });
  assert.equal(isAttentionMessage(one), true);
  assert.equal(m.service.handleAttention(one), true);
  assert.deepEqual(m.lines(), ['Robin replied in #build: Message 7']);
  assert.equal(m.service.handleAttention(one), false, 'the same message once more, after a reconnect');
  assert.equal(m.shows.length, 1);
  m.click();
  assert.deepEqual(m.opened, [{
    type: 'message',
    target: { type: 'channel_entry', channel_id: 'c-build', epoch: '1', root_id: 'm3', entry_id: 'm7' },
    inboxRef: { id: 'im:c-build/m3', generation: 7 },
  }]);
  assert.deepEqual(m.lines(), []);
});

test('the main switch is off: nothing is shown', () => {
  const m = mac({ desktop: false });
  assert.equal(m.service.handleAttention(message(1)), false);
  assert.deepEqual(m.shows, []);
});

test('several in a row are one notification with the conversation as its title, silent after the first', () => {
  const m = mac();
  m.service.handleAttention(message(1, { channel: 'c', title: 'Robin mentioned you in #build', conversation: '#build' }));
  m.wait(2_000);
  m.service.handleAttention(message(2, { channel: 'c', title: 'Sam mentioned you in #build', conversation: '#build' }));
  assert.deepEqual(m.lines(), ['#build: 2 new messages']);
  assert.deepEqual(m.shows.map(item => item.silent), [false, true]);
  m.click();
  assert.equal((m.opened[0] as { target: { entry_id: string } }).target.entry_id, 'm2', 'the newest one');
  m.service.handleAttention(message(3, { channel: 'other', title: 'Ash', conversation: 'Ash' }));
  assert.deepEqual(m.lines(), ['Ash: Message 3'], 'another conversation is not joined to it');
});

test('a thousand messages at once are drawn a few times, and the last number is right', () => {
  const m = mac();
  for (let n = 1; n <= 1_000; n++) {
    m.service.handleAttention(message(n));
    m.wait(1);
    if (n % 500 === 0) m.redraw();
  }
  assert.equal(m.shows.length, 4, 'the first, the first joined one, and one for each half second');
  assert.deepEqual(m.lines(), ['Morgan: 1000 new messages']);
  assert.equal(m.shows.filter(item => !item.silent).length, 1);
  m.click();
  assert.equal((m.opened[0] as { target: { entry_id: string } }).target.entry_id, 'm1000');
});

test('what was read meanwhile is not drawn again', () => {
  const m = mac();
  for (const n of [1, 2, 3]) m.service.handleAttention(message(n));
  m.service.applyAttentionControl(control('im:dm-1', 3));
  assert.deepEqual(m.lines(), []);
  m.redraw();
  assert.deepEqual(m.lines(), []);
});

test('reading a conversation takes its notifications away, up to where it was read', () => {
  const m = mac();
  m.service.handleAttention(message(4));
  m.service.applyAttentionControl(control('im:dm-1', 3));
  assert.deepEqual(m.lines(), ['Morgan: Message 4'], 'the fourth is still unread');
  m.service.applyAttentionControl(control('im:dm-1', 4));
  assert.deepEqual(m.lines(), []);
  assert.equal(m.service.handleAttention(message(2)), false, 'a late one that was read already');
  assert.deepEqual(m.lines(), []);
  m.wait(10_000);
  assert.equal(m.service.handleAttention(message(5)), true);
});

test('a thread and its channel are read apart; a muted or deleted conversation takes its threads along', () => {
  const m = mac();
  m.service.handleAttention(message(5, { channel: 'c', root: 'm1' }));
  m.service.handleAttention(message(6, { channel: 'c' }));
  m.service.handleAttention(message(1, { channel: 'c2', body: 'Elsewhere' }));
  m.service.applyAttentionControl(control('im:c', 9));
  assert.deepEqual(m.lines(), ['Morgan: Message 5', 'Morgan: Elsewhere']);
  m.service.applyAttentionControl(control('im:c', 9, { read: true, terminal: true }));
  assert.deepEqual(m.lines(), ['Morgan: Elsewhere']);
});

test('a deleted message takes away its own notification only', () => {
  const m = mac();
  m.service.handleAttention(message(5));
  m.service.applyAttentionControl(control('im:dm-1', 4, { terminal: true }));
  assert.deepEqual(m.lines(), ['Morgan: Message 5']);
  m.wait(10_000);
  m.service.handleAttention(message(6));
  m.service.applyAttentionControl(control('im:dm-1', 6, { terminal: true }));
  assert.deepEqual(m.lines(), ['Morgan: Message 5'], 'the one before it was not deleted');
  m.service.applyAttentionControl(control('im:dm-1', 5, { terminal: true }));
  assert.deepEqual(m.lines(), []);
});

test('after a crash the notification still opens its message, is asked about, and is taken away once read', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gian-message-notes-'));
  try {
    const m = mac({ path: join(dir, 'notifications.json') });
    m.service.handleAttention(message(7, { channel: 'c', root: 'm2' }));
    m.service.handleAttention(message(8, { channel: 'c', root: 'm2' })); // joined: it leads to the newest
    m.service.handleAttention(message(3));
    m.restart();
    assert.deepEqual(m.service.attentionLookupRefs(), [{ id: 'im:c/m2', generation: 8 }, { id: 'im:dm-1', generation: 3 }]);
    m.service.applyAttentionControl(control('im:dm-1', 3));
    assert.deepEqual(m.lines(), ['Morgan: 2 new messages']);
    m.click();
    assert.deepEqual(m.opened, [{
      type: 'message',
      target: { type: 'channel_entry', channel_id: 'c', epoch: '1', root_id: 'm2', entry_id: 'm8' },
      inboxRef: { id: 'im:c/m2', generation: 8 },
    }]);
    m.service.handleAttention(turn);
    m.restart();
    m.click();
    assert.deepEqual(m.opened[1], { type: 'session', sessionId: 's1', turn: 2, kind: 'turn-completed', event: 'turn_complete', sessionName: 'Build' },
      'a session is no item of the inbox that could be marked as read');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a session that is read takes its "Turn complete" away; an approval is not touched by it', () => {
  const m = mac();
  m.service.handleAttention(turn);
  m.service.handleAttention({ ...turn, id: 'a1', kind: 'approval', event: 'approval_needed', body: 'Approval needed', inbox_ref: { id: 'approval:1', generation: 1 }, target: { type: 'session', session_id: 's1', turn: 2, interaction_id: 'i1' } } as AttentionMessage);
  // As an older Host sends it: without a reference of its own.
  m.service.handleAttention({ ...turn, id: 'q1', kind: 'question', event: 'answer_needed', body: 'Answer needed' } as AttentionMessage);
  m.service.applyAttentionControl(control('session:s1', 1, { terminal: true }));
  assert.equal(m.center.size, 3, 'an older Host calls a session it does not know terminal');
  m.service.applyAttentionControl(control('session:s1', 1));
  assert.deepEqual(m.lines(), ['Build: Approval needed', 'Build: Answer needed']);
  m.service.handleAttention({ ...turn, id: 't2', turn: 3, target: { type: 'session', session_id: 's1', turn: 3 } });
  m.click();
  assert.equal((m.opened[0] as { type: string }).type, 'session');
  assert.equal('inboxRef' in (m.opened[0] as object), false, 'a session is no item of the inbox that could be marked as read');
});
