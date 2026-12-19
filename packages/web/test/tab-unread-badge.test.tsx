import { render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { TabItem } from '../src/components/shell/TabStrip.js';
import { describeHostTab, type HostConversationsRuntime } from '../src/conversations/HostConversations.js';
import { LocaleProvider } from '../src/i18n/index.js';

function fakeRuntime(entries: Record<string, { title: string; kind: 'dm' | 'group'; unread: number }>, unreadThreadCount: number): HostConversationsRuntime {
  return {
    store: {
      entry: (id: string) => {
        const item = entries[id];
        if (!item) return null;
        return { channelId: id, epoch: '1', revision: 1, title: item.title, kind: item.kind, members: [], busy: false, unread: item.unread, needsYou: 0 };
      },
    } as unknown as HostConversationsRuntime['store'],
    followed: {
      getSnapshot: () => ({ unreadThreadCount }),
    } as unknown as NonNullable<HostConversationsRuntime['followed']>,
  } as HostConversationsRuntime;
}

const t = (key: string) => {
  if (key === 'conversations.threads.title') return 'Threads';
  if (key === 'im.saved.later') return 'Later';
  if (key === 'im.drafts.title') return 'Drafts';
  if (key === 'conversations.badge.unreadN') return '{n} unread';
  if (key === 'conversations.threads.unreadN') return '{n} unread threads';
  return key;
};

describe('tab bar unread badges', () => {
  it('hides badge when unread is 0 or omitted, shows count when > 0, and caps at 99+', () => {
    render(
      <LocaleProvider locale="en">
        <div role="tablist">
          <TabItem id="plain" face={{ title: 'Plain', icon: null }} on={false} onActivate={vi.fn()} onClose={vi.fn()} testId="t-plain" />
          <TabItem id="zero" face={{ title: 'Zero', icon: null, badge: 0 }} on={false} onActivate={vi.fn()} onClose={vi.fn()} testId="t-zero" />
          <TabItem id="five" face={{ title: 'Five', icon: null, badge: 5, badgeLabel: '5 unread' }} on={false} onActivate={vi.fn()} onClose={vi.fn()} testId="t-five" />
          <TabItem id="many" face={{ title: 'Many', icon: null, badge: 142, badgeLabel: '142 unread' }} on={true} onActivate={vi.fn()} onClose={vi.fn()} testId="t-many" />
        </div>
      </LocaleProvider>,
    );

    expect(screen.queryByTestId('tab-badge-plain')).toBeNull();
    expect(screen.queryByTestId('tab-badge-zero')).toBeNull();

    const fiveBadge = screen.getByTestId('tab-badge-five');
    expect(fiveBadge).toHaveTextContent('5');
    expect(fiveBadge).toHaveAttribute('aria-label', '5 unread');
    expect(within(screen.getByTestId('t-five')).getByRole('button')).toBeInTheDocument();

    const manyBadge = screen.getByTestId('tab-badge-many');
    expect(manyBadge).toHaveTextContent('99+');
    expect(manyBadge).toHaveAttribute('aria-label', '142 unread');
    expect(within(screen.getByTestId('t-many')).getByRole('button')).toBeInTheDocument();
  });

  it('populates badges from host runtime for IM channels, DMs, and Threads only', () => {
    const runtime = fakeRuntime({
      ch1: { title: 'Build', kind: 'group', unread: 3 },
      ch0: { title: 'Quiet', kind: 'group', unread: 0 },
      dm1: { title: 'Dev Bot', kind: 'dm', unread: 120 },
    }, 7);

    expect(describeHostTab(runtime, { kind: 'conversation', channelId: 'ch1' }, [], t)).toMatchObject({
      title: 'Build', badge: 3, badgeLabel: '3 unread',
    });
    expect(describeHostTab(runtime, { kind: 'conversation', channelId: 'ch0' }, [], t).badge).toBeUndefined();
    expect(describeHostTab(runtime, { kind: 'conversation', channelId: 'dm1' }, [], t)).toMatchObject({
      title: 'Dev Bot', badge: 120, badgeLabel: '120 unread',
    });
    expect(describeHostTab(runtime, { kind: 'im', view: 'threads' }, [], t)).toMatchObject({
      title: 'Threads', unreadLabel: '7 unread threads',
    });
    expect(describeHostTab(runtime, { kind: 'im', view: 'threads' }, [], t).badge).toBeUndefined();
    expect(describeHostTab(runtime, { kind: 'im', view: 'later' }, [], t).badge).toBeUndefined();
    expect(describeHostTab(runtime, { kind: 'im', view: 'drafts' }, [], t).badge).toBeUndefined();
    expect(describeHostTab(fakeRuntime({}, 0), { kind: 'im', view: 'threads' }, [], t).unreadLabel).toBeUndefined();
  });
});
