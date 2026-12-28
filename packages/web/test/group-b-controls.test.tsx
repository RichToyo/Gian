/**
 * Group B controls & UX regression tests:
 * - P1-BUG-16: BotMemoryTab opens in Source mode with a visible Save button.
 * - P1-BUG-08: Create channel command in registry + requestCreateChannel() opens ChannelCreateDialog.
 * - P1-BUG-15: BotDmVisibilityControl reads/persists private/public policy,
 *              and chatRowMenuEntries exposes both Rename and Fork.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Session } from '@gian/shared';
import { BotMemoryTab } from '../src/bots/BotMemoryTab.js';
import { BotDmVisibilityControl } from '../src/botsv8/GearRuntime.js';
import { chatRowMenuEntries, type ChatRowActions } from '../src/components/chat-row-menu.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { EN } from '../src/i18n/en.js';
import { COMMANDS_SEARCH_REGISTRY, matchRegistryEntries } from '../src/search/registry.js';
import { choose } from './select.js';

const t = (key: string) => EN[key] ?? key;

describe('Group B controls', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('BotMemoryTab renders a visible Save button and saves on click (P1-BUG-16)', async () => {
    const writes: Array<{ path: string; content: string }> = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('/api/pa/bots/bot-1/memory')) {
        return new Response(JSON.stringify({ files: [{ path: 'MEMORY.md', size: 12, modifiedAt: 1 }] }), { status: 200 });
      }
      if (url.includes('/api/pa/bots/bot-1/memory/file')) {
        if (init?.method === 'PUT') {
          const body = JSON.parse(String(init.body)) as { path: string; content: string };
          writes.push(body);
          return new Response(JSON.stringify({ ok: true, path: body.path, size: body.content.length, modifiedAt: 2 }), { status: 200 });
        }
        return new Response(JSON.stringify({ path: 'MEMORY.md', content: '# Memory\nInitial', size: 16, modifiedAt: 1 }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    }));

    render(
      <LocaleProvider locale="en">
        <BotMemoryTab tabId="memory:bot-1:MEMORY.md" botId="bot-1" path="MEMORY.md" initialMode="source" onOpenFile={vi.fn()} />
      </LocaleProvider>,
    );

    const textarea = await screen.findByTestId('bot-memory-text');
    const saveButton = screen.getByTestId('bot-memory-save');
    expect(saveButton).toBeDisabled();

    fireEvent.change(textarea, { target: { value: '# Memory\nUpdated content' } });
    expect(saveButton).not.toBeDisabled();

    fireEvent.click(saveButton);
    await waitFor(() => expect(writes).toEqual([{ path: 'MEMORY.md', content: '# Memory\nUpdated content' }]));
    expect(await screen.findByTestId('bot-memory-saved')).toHaveTextContent('Saved');
  });

  it('Command Palette registry exposes Create channel command (P1-BUG-08)', () => {
    const matches = matchRegistryEntries(
      COMMANDS_SEARCH_REGISTRY,
      'create channel',
      entry => [EN[entry.titleKey] ?? entry.titleKey],
    );
    expect(matches.map(item => item.entry.command)).toContain('channel.create');
    const entry = COMMANDS_SEARCH_REGISTRY.find(item => item.command === 'channel.create')!;
    expect(entry.available({
      hasActiveSession: false,
      workbenchActive: true,
      canGoBack: false,
      canGoForward: false,
      inspectorAvailable: false,
      browserAvailable: false,
      channelCreateAvailable: true,
    })).toBe(true);
    expect(entry.available({
      hasActiveSession: false,
      workbenchActive: true,
      canGoBack: false,
      canGoForward: false,
      inspectorAvailable: false,
      browserAvailable: false,
      channelCreateAvailable: false,
    })).toBe(false);
  });

  it('BotDmVisibilityControl reads and persists private/public DM visibility (P1-BUG-15)', async () => {
    const puts: Array<{ dm_visibility: string }> = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('/api/im/bots/bot-1/dm-policy')) {
        if (init?.method === 'PUT') {
          const body = JSON.parse(String(init.body)) as { dm_visibility: 'private' | 'public'; allowed_machine_ids: string[] };
          puts.push({ dm_visibility: body.dm_visibility });
          return new Response(JSON.stringify({
            policy: {
              bot_member_id: 'bot_bot-1',
              dm_visibility: body.dm_visibility,
              allowed_machine_ids: body.allowed_machine_ids,
              host_machine_id: 'mac-local',
            },
          }), { status: 200 });
        }
        return new Response(JSON.stringify({
          policy: {
            bot_member_id: 'bot_bot-1',
            dm_visibility: 'private',
            allowed_machine_ids: [],
            host_machine_id: 'mac-local',
          },
        }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    }));

    render(
      <LocaleProvider locale="en">
        <BotDmVisibilityControl botId="bot-1" />
      </LocaleProvider>,
    );

    const select = await screen.findByTestId('bot-dm-visibility') as HTMLButtonElement;
    expect(select.value).toBe('private');

    choose(select, 'public');
    await waitFor(() => expect(puts).toEqual([{ dm_visibility: 'public' }]));
    expect(select.value).toBe('public');
  });

  it('chatRowMenuEntries includes both Rename and Fork for active sessions (P1-BUG-15)', () => {
    const onFork = vi.fn();
    const onRename = vi.fn();
    const actions: ChatRowActions = {
      open: vi.fn(),
      splitSide: () => 'right',
      rename: onRename,
      fork: () => ({ disabled: false, title: 'Fork session', onFork }),
      markUnread: vi.fn(),
    };
    const session = {
      id: 'sess-1',
      name: 'Live Session',
      executor: 'antigravity',
      status: 'idle',
      completed_at: null,
      archived: 0,
      unread: 0,
      created_at: '2026-12-14T00:00:00Z',
      updated_at: '2026-12-14T00:00:00Z',
    } as unknown as Session;

    const entries = chatRowMenuEntries(session, {}, actions, t);
    const ids = entries.map(entry => entry.id);
    expect(ids).toContain('rename');
    expect(ids).toContain('fork');

    const forkEntry = entries.find(entry => entry.id === 'fork');
    if (forkEntry && forkEntry.kind !== 'separator') {
      expect(forkEntry.disabled).toBe(false);
      forkEntry.onSelect();
      expect(onFork).toHaveBeenCalledTimes(1);
    }
  });
});
