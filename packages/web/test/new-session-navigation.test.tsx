// SES-001 navigation lifecycle: a new session is a tab with a draft that comes
// back, not a modal route lock. Another session may take its place at any time;
// opening it again for the same Workspace resumes its draft, while a confirmed
// create clears that draft for the next session.

import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Workspace } from '@gian/shared';
import { LocaleProvider } from '../src/i18n/index.js';
import { createOperationStore } from '../src/operations/store.js';
import { OperationStoreProvider } from '../src/operations/use-operations.js';
import type { OperationRun } from '../src/operations/types.js';
import { CodingView, type CodingViewProps } from '../src/views/CodingView.js';
import { typeInlineComposer } from './inline-composer-test-utils.js';

vi.mock('../src/api.js', () => ({
  peekAgents: vi.fn(() => null),
  loadAgents: vi.fn().mockResolvedValue([
    {
      id: 'kimi',
      name: 'Kimi Code',
      pluginId: 'kimi',
      proxy: null,
      ready: true,
      cli: { state: 'ready', path: '/bin/kimi', version: '1.0.0', source: 'path' },
      plugin: { state: 'ready', path: '/proxy/kimi', version: '0.1.0', source: 'github-release' },
      defaults: { model: '', thinking: '', mode: '', options: {} },
      officialInstallUrl: 'https://example.invalid',
    },
  ]),
  loadProxyModels: vi.fn().mockResolvedValue([]),
  loadProxyCapabilities: vi.fn().mockResolvedValue({
    protocolVersion: 'test', models: [], modes: [], slashCommands: [],
  }),
}));

const workspace: Workspace = {
  id: 'ws-1',
  name: 'Alpha',
  path: '/tmp/alpha',
  sort_order: 0,
  hidden: 0,
  pinned: 0,
  created_at: '2026-08-01T00:00:00Z',
  updated_at: '2026-08-01T00:00:00Z',
};

const pendingRun: OperationRun = {
  id: 'create-1',
  name: 'session.create',
  entityKey: 'session:new',
  phase: 'pending',
  startedAt: 1,
};

function wrapper({ children }: { children: ReactNode }) {
  return (
    <LocaleProvider locale="en">
      <OperationStoreProvider store={createOperationStore()}>
        {children}
      </OperationStoreProvider>
    </LocaleProvider>
  );
}

function props(overrides: Partial<CodingViewProps> = {}): CodingViewProps {
  return {
    workspaces: [workspace],
    onNewWorkspace: vi.fn(),
    onCreateSession: vi.fn(() => pendingRun),
    creatingSession: false,
    onClearSessionCreateRun: vi.fn(),
    onVerifySessionCreate: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

describe('New Session navigation lifecycle', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
  });

  it('comes back with its draft after another session took its place, and is empty again once it is confirmed', async () => {
    const page = props();
    const first = render(<CodingView {...page} />, { wrapper });
    await screen.findByText('Kimi Code');
    await userEvent.type(screen.getByTestId('ns-title-input'), 'Recoverable draft');
    typeInlineComposer(screen.getByTestId('ns-message-input'), 'keep this work');
    // Another session is picked: its tab is no longer on screen.
    first.unmount();

    const again = render(<CodingView {...page} />, { wrapper });
    expect(await screen.findByTestId('ns-title-input')).toHaveValue('Recoverable draft');
    expect(screen.getByTestId('ns-message-input')).toHaveTextContent('keep this work');
    await userEvent.click(screen.getByTestId('ns-send'));
    expect(page.onCreateSession).toHaveBeenCalledWith(expect.objectContaining({
      workspaceId: 'ws-1',
      firstMessage: 'keep this work',
    }));
    // Until the Host has it, the draft is there in case it fails.
    again.rerender(<CodingView {...page} sessionCreateRun={pendingRun} />);
    expect(page.onClearSessionCreateRun).not.toHaveBeenCalled();
    again.rerender(<CodingView {...page} sessionCreateRun={{ ...pendingRun, phase: 'confirmed' }} />);
    expect(page.onClearSessionCreateRun).toHaveBeenCalledTimes(1);
    again.unmount();

    render(<CodingView {...page} />, { wrapper });
    expect(await screen.findByTestId('ns-title-input')).toHaveValue('');
    expect(screen.getByTestId('ns-message-input')).toHaveTextContent('');
  });
});
