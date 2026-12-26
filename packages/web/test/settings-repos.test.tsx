/** Settings › Files & Git › Repos (v0.8.4): what the menu of Files did with a
 *  repo before: new, edit, reveal and remove. */
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Workspace } from '@gian/shared';
import { __resetFeedback, getSnapshot, resolveConfirm } from '../src/feedback.js';
import { stateSyncFixture } from './fixtures/ws-contract.js';
import { renderSettingsPage } from './settings-page-harness.js';
import { mockFetch } from './setup.js';

const repo = (id: string, name: string, path: string): Workspace => ({ id, name, path, sort_order: 0, hidden: 0, pinned: 0, created_at: '', updated_at: '' });
const REPOS = [repo('w1', 'shop', '/Users/owner/Work/shop'), repo('w2', 'notes', '/srv/notes')];
afterEach(() => __resetFeedback());

describe('Repos', () => {
  it('lists each with its folder; New repo… and Edit open the dialogs', async () => {
    const [onNewWorkspace, onEditWorkspace] = [vi.fn(), vi.fn()];
    renderSettingsPage('files', stateSyncFixture().config, { workspaces: REPOS, onNewWorkspace, onEditWorkspace });
    expect(screen.getByTestId('settings-repo-w1')).toHaveTextContent('shop~/Work/shop');
    expect(screen.getByTestId('settings-repo-w2')).toHaveTextContent('notes/srv/notes');
    fireEvent.click(screen.getByTestId('settings-repo-new'));
    expect(onNewWorkspace).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: /notes/ }));
    fireEvent.click(await screen.findByTestId('ctx-edit'));
    expect(onEditWorkspace).toHaveBeenCalledWith(REPOS[1]);
  });

  it('Reveal shows it in Finder, Remove asks first', async () => {
    const calls: string[] = [];
    mockFetch(async (input, init) => { calls.push(`${init?.method ?? 'GET'} ${String(input)}`); return new Response(JSON.stringify({ ok: true })); });
    renderSettingsPage('files', stateSyncFixture().config, { workspaces: REPOS });
    fireEvent.click(screen.getByRole('button', { name: /shop/ }));
    fireEvent.click(await screen.findByTestId('ctx-reveal'));
    await waitFor(() => expect(calls).toContain('POST /api/working_trees/ws%3Aw1/reveal'));
    for (const yes of [false, true]) {
      fireEvent.click(screen.getByRole('button', { name: /shop/ }));
      fireEvent.click(await screen.findByTestId('ctx-remove'));
      await waitFor(() => expect(getSnapshot().confirms).toHaveLength(1));
      expect(calls.filter(call => call.startsWith('DELETE'))).toEqual([]);
      await act(async () => { resolveConfirm(getSnapshot().confirms[0]!.id, yes); });
    }
    await waitFor(() => expect(calls.filter(call => call.startsWith('DELETE'))).toEqual(['DELETE /api/workspaces/w1']));
  });

  it('with none, says what a repo is for', () => {
    renderSettingsPage('files', stateSyncFixture().config, { workspaces: [], onNewWorkspace: vi.fn() });
    expect(screen.getByTestId('settings-repo-new')).toBeInTheDocument();
    expect(screen.getByText('A folder on this Mac or a Git URL. Sessions start in it.')).toBeInTheDocument();
  });
});
