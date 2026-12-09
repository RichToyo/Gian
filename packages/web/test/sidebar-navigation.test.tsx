import { fireEvent, render, screen } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { useState } from 'react';
import type { MouseEvent as ReactMouseEvent } from 'react';
import type { Session, Task, Workspace } from '@gian/shared';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { LocaleProvider } from '../src/i18n/index.js';
import { SessionsSidebar } from '../src/components/SessionsSidebar.js';
import { ContextMenuProvider } from '../src/components/ContextMenu.js';
import { __resetScheduleBadgeForTest } from '../src/controllers/use-schedules.js';
import { mockFetch } from './setup.js';
import { renderWithOperations } from './operation-test-utils.js';
import { makeSchedule } from './schedule-fixtures.js';

const workspace = {
  id: 'ws-1',
  name: 'Gian-Dev',
  hidden: 0,
  pinned_at: null,
  sort_order: null,
} as Workspace;

const session = {
  id: 'session-1',
  name: 'Restore the sidebar',
  workspace_id: workspace.id,
  task_id: null,
  type: 'session',
  executor: 'codex',
  status: 'idle',
  unread: 0,
  archived: 0,
  pinned_at: null,
  completed_at: null,
  updated_at: '2026-09-04T08:00:00.000Z',
} as Session;

const task = {
  id: 'task-1',
  name: 'Sidebar memory',
  status: 'open',
  sort_order: null,
  created_at: '2026-09-04T08:00:00.000Z',
  updated_at: '2026-09-04T08:00:00.000Z',
} as Task;

function renderPage(options: { mode?: 'agents' | 'tasks' | 'sessions'; sessions?: Session[] } = {}) {
  const onNewChat = vi.fn();
  const onNewWorkspace = vi.fn();
  const onPinSession = vi.fn();
  const onArchiveSession = vi.fn();
  const onSelectSession = vi.fn();

  const rendered = renderWithOperations(
    <LocaleProvider locale="en">
      <ContextMenuProvider>
        <SessionsSidebar
          mode={options.mode ?? 'sessions'}
          onNewChat={onNewChat}
          workspaces={[workspace]}
          sessions={options.sessions ?? [session]}
          activeSessionId={session.id}
          onNewWorkspace={onNewWorkspace}
          onPinSession={onPinSession}
          onArchiveSession={onArchiveSession}
          onSelect={onSelectSession}
        />
      </ContextMenuProvider>
    </LocaleProvider>,
  );

  return {
    onNewChat,
    onNewWorkspace,
    onSelectSession,
    transport: rendered.transport,
    view: rendered,
  };
}

describe('Panel 1 conversation list', () => {
  beforeEach(() => {
    // The schedule badge store is a module-level singleton — reset it so each
    // test hydrates from its own fetch mock.
    __resetScheduleBadgeForTest();
    // All folds a repo's chats under its row; these tests look at the rows.
    localStorage.clear();
    localStorage.setItem('gian.messages.open', JSON.stringify(['repo:ws-1']));
  });

  it('marks sessions owning a live schedule with a row-end timer badge', async () => {
    const plain = { ...session, id: 'session-2', name: 'Plain chat' } as Session;
    mockFetch(async input => {
      const url = String(input);
      if (url.startsWith('/api/schedules')) {
        return new Response(JSON.stringify({
          schedules: [makeSchedule({ control_session_id: session.id })],
          next_cursor: null,
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    renderPage({ sessions: [session, plain] });

    // Only the bound session carries the lucide timer glyph (2026-09-15 owner).
    const badge = await screen.findByTestId(`session-schedule-${session.id}`);
    expect(badge.querySelector('svg')).not.toBeNull();
    // No slot is reserved on plain rows.
    expect(screen.queryByTestId('session-schedule-session-2')).toBeNull();
    expect(screen.getByTestId('session-row-session-2')
      .querySelector('.ri-schedule-badge')).toBeNull();
    // Placement: inside .ri-row1, right after the title (owner 2026-12-03).
    expect(badge.parentElement?.classList.contains('ri-row1')).toBe(true);
    expect(badge.parentElement?.firstElementChild).toHaveClass('ri-title');
    // The Agent logo leads the row (0.7.0); the avatar column stays clean.
    expect(badge.closest('.session-row')?.querySelector(':scope > .ri-agent')).not.toBeNull();
  });

  it('marks sessions that created a child via Gian MCP with a row-start compass badge', async () => {
    // The compass marks the CALLER — the conversation that invoked the Gian
    // MCP session.create tool. created_by_session_id sits on the CHILD, so the
    // caller set is derived from the full session list; the child itself and
    // unrelated sessions get no badge.
    const child = { ...session, id: 'session-child', name: 'Delegated chat', created_by_session_id: session.id } as Session;
    const plain = { ...session, id: 'session-2', name: 'Plain chat' } as Session;
    renderPage({ sessions: [session, child, plain] });

    const badge = await screen.findByTestId('session-delegated-session-1');
    expect(badge).toHaveClass('ri-delegate-badge');
    expect(badge.querySelector('svg')).not.toBeNull();
    expect(screen.queryByTestId('session-delegated-session-child')).toBeNull();
    expect(screen.queryByTestId('session-delegated-session-2')).toBeNull();
    // Placement: inside .ri-row1, right after the title (owner 2026-12-03).
    expect(badge.parentElement?.classList.contains('ri-row1')).toBe(true);
    expect(badge.parentElement?.firstElementChild).toHaveClass('ri-title');
    // The Agent logo leads the row (0.7.0); the avatar column stays clean.
    expect(badge.closest('.session-row')?.querySelector(':scope > .ri-agent')).not.toBeNull();
  });

  it('heads the list with "Messages", a new-message button and the filters, with no list switch', () => {
    // 0.7.0 (owner 2026-12-03): one list — no Repos/Tasks switch; IM inbox
    // (2026-12-05): All keeps its own Pinned / Bots / Repos / Tasks sections.
    const handlers = renderPage();
    const head = screen.getByRole('heading', { name: 'Messages' });
    const row = screen.getByTestId(`session-row-${session.id}`);
    // Sections are the left rail's job; the list carries none of them.
    for (const id of ['nav-agents', 'nav-connectors', 'nav-timer', 'sb-nav-agents', 'sb-list-switch', 'sb-section-projects', 'sb-section-assistants']) {
      expect(screen.queryByTestId(id)).toBeNull();
    }
    expect(head.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByTestId('messages-filters')).toHaveTextContent('AllUnreadLaterNeeds youActive');
    fireEvent.click(screen.getByTestId('chats-new'));
    expect(handlers.onNewChat).toHaveBeenCalledTimes(1);
    fireEvent.click(row);
    expect(handlers.onSelectSession).toHaveBeenCalledWith(session.id);
  });

  it('the header menu\'s New repo… calls onNewWorkspace; no repo has a "+" of its own', async () => {
    const handlers = renderPage();
    expect(screen.queryByTestId('sb-new-session-ws-1')).toBeNull();
    fireEvent.click(screen.getByTestId('messages-more'));
    fireEvent.click(await screen.findByTestId('ctx-new-repo'));
    expect(handlers.onNewWorkspace).toHaveBeenCalledTimes(1);
  });

  it('marks only the selected session row with the active class', () => {
    const other = { ...session, id: 'session-2', name: 'Other chat' } as Session;
    renderPage({ sessions: [session, other], mode: 'sessions' });
    // The CSS hooks the selected treatment (hover wash + accent edge) on
    // this class; hover styling must never set it.
    expect(screen.getByTestId(`session-row-${session.id}`)).toHaveClass('active');
    expect(screen.getByTestId('session-row-session-2')).not.toHaveClass('active');
  });

  it('clears the rail selection highlight on non-session pages (agents/custom/timer)', () => {
    // Owner 2026-09-24: opening Agents selects the page nav, so the session
    // row must not keep its active class — only one selection shows at a time.
    renderPage({ mode: 'agents' });
    expect(screen.getByTestId(`session-row-${session.id}`)).not.toHaveClass('active');
  });

  it("caps each of All's sections at 50 rows and reveals 50 more per Show more click", () => {
    // Chats with no repo are rows of their own at the end of Repos.
    const many = Array.from({ length: 53 }, (_, index) => ({
      ...session,
      id: `session-${index + 1}`,
      name: `Row ${index + 1}`,
      workspace_id: null,
      updated_at: new Date(Date.UTC(2026, 8, 4, 8, 0, 0) - index * 60_000).toISOString(),
    }));
    renderPage({ sessions: many });
    expect(screen.getByTestId('session-row-session-50')).toBeInTheDocument();
    expect(screen.queryByTestId('session-row-session-51')).not.toBeInTheDocument();
    const more = screen.getByTestId('messages-show-more-repos');
    expect(more).toHaveTextContent('Show more (3 more)');
    fireEvent.click(more);
    expect(screen.getByTestId('session-row-session-53')).toBeInTheDocument();
    expect(screen.queryByTestId('messages-show-more-repos')).not.toBeInTheDocument();
  });

  it('keeps group hover actions out of flow so names are not pre-truncated', () => {
    // Regression (2026-09-06): .sb-group-acts sat in flow with opacity 0, so
    // group names ellipsized ~20px early even before any button appeared.
    const css = readFileSync('src/styles/gian-v2.css', 'utf8');
    const acts = css.match(/\.sb-group-acts\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(acts).toMatch(/position:\s*absolute/);
    expect(acts).not.toMatch(/margin-left:\s*auto/);
    // …and its backdrop must not paint off-hover (an always-on background
    // rendered an empty pill over every group header).
    expect(acts).not.toMatch(/background:/);
  });

  it('pins the Messages head above the scroll area so list rows hard-clip at its top edge', () => {
    // 2026-10-08 (owner): scrolled rows must never render behind the list's
    // head; the head lives in the pinned `.sb-pin` ABOVE `.sb-scroll`.
    renderPage();
    const head = screen.getByRole('heading', { name: 'Messages' });
    expect(head.closest('.side-head')).not.toBeNull();
    expect(head.closest('.sb-scroll')).toBeNull();
    // The filters sit pinned with the head, above the scrolling rows.
    const filters = head.closest('.side-head')!.nextElementSibling;
    expect(filters).toHaveAttribute('data-testid', 'messages-filters');
    expect(filters!.nextElementSibling).toHaveClass('sb-scroll');
    const gianV2 = readFileSync('src/styles/gian-v2.css', 'utf8');
    const shell = readFileSync('src/styles/ide-shell.css', 'utf8');
    expect(shell.match(/\.side-head\s*\{([^}]*)\}/)?.[1] ?? '').toMatch(/flex:\s*none/);
    expect(gianV2.match(/\.sb-scroll\s*\{([^}]*)\}/)?.[1] ?? '').toMatch(/overflow-y:\s*auto/);
  });

  it('keeps the airy rail type scale (2026-09-07 owner call)', () => {
    // Owner call: the rail reads bigger and more breathable — 17px primary
    // icons (same as the collapsed icon rail), with text/spacing to match.
    const gianV2 = readFileSync('src/styles/gian-v2.css', 'utf8');
    const nav = readFileSync('src/styles/sidebar-navigation.css', 'utf8');
    const components = readFileSync('src/styles/components.css', 'utf8');
    // Section labels 13px/600, left edge aligned with the nav rows' text
    // (2026-09-08), group counts 11px, row age 11px (--fz-10).
    const section = gianV2.match(/\.sb-section\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(section).toMatch(/var\(--fz-12\)/);
    expect(section).toMatch(/padding:\s*3px 10px/);
    expect(gianV2.match(/\.sb-group \.count\s*\{([^}]*)\}/)?.[1] ?? '').toMatch(/11px/);
    expect(gianV2.match(/\.ri-age\s*\{([^}]*)\}/)?.[1] ?? '').toMatch(/var\(--fz-10\)/);
    expect(components.match(/\.ri-age\s*\{([^}]*)\}/)?.[1] ?? '').toMatch(/var\(--fz-10\)/);
    // Nav rows 14px/600 with 32px minimum height.
    const navrow = nav.match(/\.sb-navrow\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(navrow).toMatch(/var\(--fz-13\)/);
    expect(navrow).toMatch(/min-height:\s*32px/);
    // Session-row titles sit exactly in the group-name text column
    // (2px margin + 10px padding + 18px icon + 7px gap = 37px, 2026-09-09).
    expect(gianV2.match(/\.rail-item\.session-row\s*\{([^}]*)\}/)?.[1] ?? '')
      .toMatch(/padding-left:\s*37px/);
    // The Show more row lands its text on the same column (2px margin + 35px
    // padding, 2026-09-10).
    expect(nav.match(/\.sb-showmore\s*\{([^}]*)\}/)?.[1] ?? '')
      .toMatch(/padding:\s*4px 8px 4px 35px/);
  });

  it('never opens a horizontal scroll axis in the rail (2026-10-08)', () => {
    // `.sb-section` was `width: 100%` with 2px side margins — the margin box
    // overflowed the scroll container by 4px and put a horizontal scrollbar
    // at the rail bottom. Fix: drop the width (auto fills minus margins,
    // like .sb-group) and pin overflow-x on the scroll container as a guard.
    const gianV2 = readFileSync('src/styles/gian-v2.css', 'utf8');
    const scroll = gianV2.match(/\.sb-scroll\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(scroll).toMatch(/overflow-x:\s*(hidden|clip)/);
    const section = gianV2.match(/\.sb-section\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(section).toMatch(/margin:\s*12px 2px 2px/);
    expect(section).not.toMatch(/width:\s*100%/);
  });

  it('shows no hover card or hover buttons; the row menu holds pin, rename and archive', async () => {
    const other = { ...session, id: 'session-2', name: 'Another chat' } as Session;
    renderPage({ sessions: [session, other] });
    const row = screen.getByTestId(`session-row-${other.id}`);
    fireEvent.mouseEnter(row);
    await new Promise(resolve => setTimeout(resolve, 800));
    expect(document.querySelector('.session-hover-card')).toBeNull();
    expect(row.querySelector('.ri-acts')).toBeNull();
    expect(row).toHaveAttribute('title', 'Another chat');
  });
});

