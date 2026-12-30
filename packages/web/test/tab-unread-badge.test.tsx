import { act, render, renderHook, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { MenuProvider } from '../src/ui/index.js';
import { Workbench } from '../src/components/shell/Workbench.js';
import { describeHostTab, type HostConversationsRuntime } from '../src/conversations/HostConversations.js';
import { LocaleProvider } from '../src/i18n/index.js';
import type { TabFace } from '../src/components/shell/TabRow.js';
import { useConversationIds } from '../src/nav/places.js';
import { initialWorkbench, openTab } from '../src/workbench/model.js';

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
    const faces: Record<string, Partial<TabFace>> = { plain: {}, zero: { badge: 0 }, five: { badge: 5, badgeLabel: '5 unread' }, many: { badge: 142, badgeLabel: '142 unread' } };
    render(
      <LocaleProvider locale="en">
        <MenuProvider>
          <Workbench
            state={Object.keys(faces).reduce((state, sessionId) => openTab(state, { kind: 'chat', sessionId }), initialWorkbench())}
            describe={({ ref }) => ({ title: 'Tab', icon: null, ...(ref.kind === 'chat' ? faces[ref.sessionId] : {}) })}
            {...{ update: vi.fn(), renderTab: () => null, renderEmpty: () => null, tabMenu: () => [], stripMenu: () => [], onClose: vi.fn(), onNewTab: vi.fn() }}
          />
        </MenuProvider>
      </LocaleProvider>,
    );

    expect(screen.queryByTestId('tab-badge-chat:plain')).toBeNull();
    expect(screen.queryByTestId('tab-badge-chat:zero')).toBeNull();

    const fiveBadge = screen.getByTestId('tab-badge-chat:five');
    expect(fiveBadge).toHaveTextContent('5');
    expect(fiveBadge).toHaveAttribute('aria-label', '5 unread');
    expect(within(screen.getByTestId('tab-chat:five')).getByRole('button')).toBeInTheDocument();

    const manyBadge = screen.getByTestId('tab-badge-chat:many');
    expect(manyBadge).toHaveTextContent('99+');
    expect(manyBadge).toHaveAttribute('aria-label', '142 unread');
    expect(within(screen.getByTestId('tab-chat:many')).getByRole('button')).toBeInTheDocument();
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

  it('a tab takes the new name of its conversation at once', () => {
    let directory = [{ channelId: 'ch1', title: 'Build', unread: 0 }];
    const listeners = new Set<() => void>();
    const runtime = { store: {
      getSnapshot: () => ({ directory }), entry: () => ({ ...directory[0], kind: 'group', members: [] }),
      subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); },
    } } as unknown as HostConversationsRuntime;
    const { result } = renderHook(() => { useConversationIds(runtime); return describeHostTab(runtime, { kind: 'conversation', channelId: 'ch1' }, [], t).title; });
    expect(result.current).toBe('Build');
    act(() => { directory = [{ channelId: 'ch1', title: 'Release', unread: 0 }]; for (const listener of listeners) listener(); });
    expect(result.current).toBe('Release');
  });
});
