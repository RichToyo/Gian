import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ChatContextPanel } from '../src/components/ChatContextPanel.js';
import {
  ChatPanelOpenContext,
} from '../src/presentation/chat-panel.js';
import { AgentSpawnRow, LinkBehaviorContext, MarkdownText } from '../src/transcript/items.js';
import type { AgentSpawnItem } from '../src/types.js';

function kimiAgent(overrides: Partial<AgentSpawnItem> = {}): AgentSpawnItem {
  return {
    kind: 'agent-spawn',
    id: 'agent-call-1',
    provider: 'kimi',
    agentId: 'agent-native-1',
    taskId: 'task-native-1',
    description: 'Inspect the event reducer',
    status: 'done',
    agentType: 'coder',
    background: true,
    input: { prompt: 'Read the reducer and report every lifecycle risk.' },
    output: 'Found and repaired one stale status transition.',
    startedAt: 1_000,
    updatedAt: 6_000,
    completedAt: 6_000,
    ts: 1_000,
    turn: 3,
    ...overrides,
  };
}

describe('chat-owned panel 2 detail', () => {
  it('opens an Agent from its row in the transcript', async () => {
    const user = userEvent.setup();
    const open = vi.fn();
    const item = kimiAgent();
    render(
      <ChatPanelOpenContext.Provider value={open}>
        <AgentSpawnRow item={item} />
      </ChatPanelOpenContext.Provider>,
    );
    await user.click(screen.getByRole('button', { name: /Inspect the event reducer/i }));
    expect(open).toHaveBeenLastCalledWith({ kind: 'agent', id: '3:agent-spawn:agent-call-1' });
  });

  it('shows the provider-native Kimi fields without inventing missing metrics', () => {
    render(
      <ChatContextPanel
        target={{ kind: 'agent', id: '3:agent-spawn:agent-call-1', sessionId: 'session-1' }}
        items={[kimiAgent()]}
        onClose={() => {}}
      />,
    );

    expect(screen.getByText('Kimi')).toBeInTheDocument();
    expect(screen.getByText('coder')).toBeInTheDocument();
    expect(screen.getByText('Background')).toBeInTheDocument();
    expect(screen.getByText('agent-native-1')).toBeInTheDocument();
    expect(screen.getByText('task-native-1')).toBeInTheDocument();
    expect(screen.getByText(/Read the reducer/)).toBeInTheDocument();
    expect(screen.getByText(/Found and repaired/)).toBeInTheDocument();
    expect(screen.queryByText(/tokens/i)).not.toBeInTheDocument();
  });

  it('renders full transcript detail without assigning it to a workbench rail', () => {
    render(
      <ChatContextPanel
        target={{
          kind: 'transcript-detail',
          title: 'Tool: Asking user questions',
          text: '{\n  "question": "Which path?"\n}',
          sourceId: '4:tool:ask',
          sessionId: 'session-1',
        }}
        items={[]}
        onClose={() => {}}
      />,
    );

    expect(screen.getByRole('complementary', { name: 'Tool: Asking user questions' })).toBeInTheDocument();
    expect(screen.getByText(/Which path/)).toHaveClass('chat-context-detail');
  });
});

describe('content-owned link routing', () => {
  it('routes web links to the Browser owner', async () => {
    const user = userEvent.setup();
    const openBrowser = vi.fn();
    render(
      <LinkBehaviorContext.Provider value={{ openWebUrl: openBrowser }}>
        <MarkdownText>{'[Gian docs](https://example.com/docs)'}</MarkdownText>
      </LinkBehaviorContext.Provider>,
    );

    await user.click(screen.getByRole('link', { name: 'Gian docs' }));
    expect(openBrowser).toHaveBeenCalledWith('https://example.com/docs', false);
  });
});
