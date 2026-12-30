import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { Session, Workspace } from '@gian/shared';
import {
  DEFAULT_TERMINAL_PREFERENCES,
} from '@gian/shared';
import type { SystemConfig } from '@gian/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as api from '../src/api.js';
import { __resetFeedback, getSnapshot, resolveConfirm } from '../src/feedback.js';
import { renderSettingsPage } from './settings-page-harness.js';
import { sessionContractFixture } from './fixtures/ws-contract.js';
import { choose, optionsOf } from './select.js';

vi.mock('../src/api.js', async () => {
  const actual = await vi.importActual<typeof import('../src/api.js')>('../src/api.js');
  return {
    ...actual,
    loadArchivedSessions: vi.fn(),
    loadAgents: vi.fn().mockResolvedValue([]),
    updateWorkspace: vi.fn(),
    reorderWorkspaces: vi.fn().mockResolvedValue(undefined),
  };
});

const workspaces: Workspace[] = [
  { id: 'ws-a', name: 'Alpha', path: '/repo/a', sort_order: 0, hidden: 0, pinned: 0, created_at: '2026-01-01', updated_at: '2026-01-01' },
  { id: 'ws-b', name: 'Beta', path: '/repo/b', sort_order: 1, hidden: 0, pinned: 0, created_at: '2026-01-01', updated_at: '2026-01-01' },
  { id: 'ws-hidden', name: 'Hidden', path: '/repo/hidden', sort_order: 2, hidden: 1, pinned: 0, created_at: '2026-01-01', updated_at: '2026-01-01' },
];

function config(): SystemConfig {
  return {
    host: '127.0.0.1', port: 8991, workspace_root: '~/Coding',
    theme: 'light', accent: 'azure', density: 'cozy', locale: 'en',
    font_scale_chrome: 'md', font_scale_chat: 'md', font_scale_code: 'md',
    chat_font_size: 14, chat_font_family: 'system',
    terminal: { ...DEFAULT_TERMINAL_PREFERENCES },
    default_claude_model: '', default_claude_effort: '',
    default_codex_model: '', default_codex_effort: '',
    auth_username: '', external_editors: [], open_apps: {},
  };
}

describe('Settings Archive management', () => {
  beforeEach(() => { vi.clearAllMocks(); __resetFeedback(); });

  const chat = (id: string, name: string, updated_at: string, more: Partial<Session> = {}) =>
    sessionContractFixture({ id, name, updated_at, workspace_id: 'ws-a', archived: 1, ...more }) as Session;
  const listed = () => [...document.querySelectorAll('[data-testid="settings-archive-page"] .ui-row')].map(row => row.querySelector('.ui-row-label')!.textContent);

  it('lists every archived chat at once, the last one first, with its Agent, its Repo and when', async () => {
    vi.mocked(api.loadArchivedSessions).mockResolvedValue([
      // As the Host sends them: in the order of the sidebar, and with the dates of its database.
      chat('old', 'The oldest', '2026-12-20 09:00:00'),
      chat('new', 'The newest', '2026-12-26 09:00:00', { workspace_id: 'ws-b' }),
      chat('mid', 'Between', '2026-12-24T09:00:00Z', { workspace_id: null }),
    ]);
    renderSettingsPage('archive', config(), { workspaces: workspaces });
    await waitFor(() => expect(listed()).toEqual(['The newest', 'Between', 'The oldest']));
    expect(screen.getByLabelText('Filter archived chats by Agent')).toHaveValue('all');
    expect(screen.getByLabelText('Filter archived chats by Repo')).toHaveValue('all');
    expect(optionsOf(screen.getByLabelText('Filter archived chats by Repo')).map(option => option.label)).toEqual(['All Repos', 'Alpha', 'Beta', 'Hidden', 'Unfiled']);
    expect(screen.getByText('The newest').closest('.ui-row')).toHaveTextContent(/ · Beta · Dec 26, (?:2026, )?\d\d:\d\d/);
    expect(screen.getByText('Between').closest('.ui-row')).toHaveTextContent(/ · Unfiled · /);
    expect(screen.getByText('3 chats')).toBeInTheDocument();
    expect(screen.queryByTestId('archive-more')).toBeNull();
  });

  it('names an Agent as a person knows it, in the row and in the filter, when the Host sends only its id', async () => {
    vi.mocked(api.loadArchivedSessions).mockResolvedValue([
      chat('one', 'Design review', '2026-12-26 09:00:00', { executor: 'works.earendil.pi', agent_name: null }),
      chat('two', 'Release notes', '2026-12-25 09:00:00', { executor: 'io.minimax.code', agent_name: null }),
    ]);
    renderSettingsPage('archive', config(), { workspaces: workspaces });
    expect((await screen.findByText('Design review')).closest('.ui-row')).toHaveTextContent(/Pi · Alpha · /);
    expect(document.body).not.toHaveTextContent('works.earendil.pi');
    expect(optionsOf(screen.getByLabelText('Filter archived chats by Agent')).map(option => option.label)).toEqual(['All agents', 'MiniMax Code', 'Pi']);
    choose(screen.getByLabelText('Filter archived chats by Agent'), 'MiniMax Code');
    expect(listed()).toEqual(['Release notes']);
  });

  it('the two filters and the search make it less; nothing found and nothing there have words of their own', async () => {
    vi.mocked(api.loadArchivedSessions).mockResolvedValue([
      chat('one', 'Design review', '2026-12-26 09:00:00', { agent_name: 'Claude Code' }),
      chat('two', 'Release notes', '2026-12-25 09:00:00', { agent_name: 'Codex', workspace_id: 'ws-b' }),
      chat('three', 'Release plan', '2026-12-24 09:00:00', { agent_name: 'Codex' }),
    ]);
    const view = renderSettingsPage('archive', config(), { workspaces: workspaces });
    await screen.findByText('Design review');
    choose(screen.getByLabelText('Filter archived chats by Agent'), 'Codex');
    expect(listed()).toEqual(['Release notes', 'Release plan']);
    choose(screen.getByLabelText('Filter archived chats by Repo'), 'ws-a');
    expect(listed()).toEqual(['Release plan']);
    choose(screen.getByLabelText('Filter archived chats by Agent'), 'all');
    choose(screen.getByLabelText('Filter archived chats by Repo'), 'all');
    fireEvent.change(screen.getByPlaceholderText('Search archived chats'), { target: { value: ' release ' } });
    expect(listed()).toEqual(['Release notes', 'Release plan']);
    fireEvent.change(screen.getByPlaceholderText('Search archived chats'), { target: { value: 'nowhere' } });
    expect(screen.getByText('No archived chats match these filters.')).toBeInTheDocument();
    view.unmount();
    vi.mocked(api.loadArchivedSessions).mockResolvedValue([]);
    renderSettingsPage('archive', config(), { workspaces: workspaces });
    expect(await screen.findByText('No archived chats.')).toBeInTheDocument();
  });

  it('a large archive comes in steps, by the button or as its end comes near, and starts over with another filter', async () => {
    const all = Array.from({ length: 120 }, (_, index) => chat(`c-${index}`, `Chat ${index}`, new Date(Date.UTC(2026, 11, 26) - index * 60_000).toISOString(), { agent_name: index < 100 ? 'Codex' : 'Claude Code' }));
    vi.mocked(api.loadArchivedSessions).mockResolvedValue(all);
    let near: (() => void) | null = null;
    vi.stubGlobal('IntersectionObserver', class { constructor(seen: (entries: unknown[]) => void) { near = () => { seen([{ isIntersecting: true }]); }; } observe() {} disconnect() { near = null; } });
    try {
      renderSettingsPage('archive', config(), { workspaces: workspaces });
      await waitFor(() => expect(listed()).toHaveLength(50));
      expect(screen.getByText('120 chats')).toBeInTheDocument();
      expect(screen.getByTestId('archive-more')).toHaveTextContent('Show more (70 more)');
      fireEvent.click(screen.getByTestId('archive-more'));
      expect(listed()).toHaveLength(100);
      act(() => near!());
      expect([listed().length, listed().at(-1), screen.queryByTestId('archive-more')]).toEqual([120, 'Chat 119', null]);
      choose(screen.getByLabelText('Filter archived chats by Agent'), 'Codex');
      expect([listed().length, screen.getByTestId('archive-more').textContent]).toEqual([50, 'Show more (50 more)']);
    } finally { vi.unstubAllGlobals(); }
  });

  it('restores a chat through session.archive, and its row goes', async () => {
    vi.mocked(api.loadArchivedSessions).mockResolvedValue([chat('archived-a', 'Old conversation', '2026-12-20 09:00:00')]);
    const view = renderSettingsPage('archive', config(), { workspaces: workspaces });
    expect(await screen.findByText('Old conversation')).toBeTruthy();
    // Both of its actions stand at the end of its row.
    const actions = screen.getByText('Old conversation').closest<HTMLElement>('.ui-row')!.querySelector<HTMLElement>('.ui-row-control')!;
    expect(within(actions).getAllByRole('button').map(button => button.getAttribute('aria-label') ?? button.textContent)).toEqual(['Delete', 'Unarchive']);
    fireEvent.click(screen.getByRole('button', { name: 'Unarchive' }));
    await waitFor(() => expect(view.transport.sent.at(-1)).toMatchObject({
      type: 'session:archive', session_id: 'archived-a', archived: false,
    }));
    act(() => view.transport.resolveLast());
    await waitFor(() => expect(screen.queryByText('Old conversation')).toBeNull());
  });

  it('deletes for good only after it asked', async () => {
    vi.mocked(api.loadArchivedSessions).mockResolvedValue([
      sessionContractFixture({ id: 'archived-a', name: 'Old conversation', workspace_id: 'ws-a', archived: 1 }) as Session,
    ]);
    const view = renderSettingsPage('archive', config(), { workspaces: workspaces });
    await screen.findByText('Old conversation');
    for (const yes of [false, true]) {
      fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
      await waitFor(() => expect(getSnapshot().confirms).toHaveLength(1));
      expect(view.transport.sent).toEqual([]);
      await act(async () => { resolveConfirm(getSnapshot().confirms[0]!.id, yes); });
    }
    await waitFor(() => expect(view.transport.sent.at(-1)).toMatchObject({ type: 'session:delete', session_id: 'archived-a' }));
  });
});
