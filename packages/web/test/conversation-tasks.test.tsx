// Tasks-only Worker traffic (SPEC B2 "Tasks and decisions", amendment 4):
// job cards, Worker progress and bot ↔ Worker exchanges show in Status ›
// Tasks and the read-only Worker conversation, never in a channel/DM
// timeline or thread. Tasks link to the Worker and back to the origin.
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { conversationScene } from '@gian/shared/bot-channel-fixtures';
import { LocaleProvider } from '../src/i18n/index.js';
import { ConversationStore } from '../src/conversations/conversation-store.js';
import { ConversationView, type RightPane } from '../src/conversations/ConversationView.js';
import { fixtureConversations } from '../src/conversations/fixture-conversations.js';
import { orderTasks, taskFromProjection } from '../src/conversations/tasks-model.js';
import type { TaskProjection } from '../src/conversations/shared-types.js';

beforeAll(() => {
  Element.prototype.scrollIntoView ??= function scrollIntoView() {};
});

const scene = conversationScene();

describe('tasks model', () => {
  it('maps a task projection: Worker, origin, decision and progress', () => {
    const task = taskFromProjection(scene.task as TaskProjection, { agentOf: () => 'codex' });
    expect(task).toMatchObject({
      id: 'task', title: 'Verify', state: 'needs_you', origin: { channelId: 'build', botId: 'inbox', rootId: 'question' },
      workers: [{ sessionId: 'worker', title: 'Check build', agent: 'codex', state: 'waiting' }],
      decision: { occurrenceId: 'occurrence', sessionId: 'worker', interactionId: 'interaction', labels: ['Allow once'] },
      ownerResolution: null,
    });
    // The private exchange, both speakers in task order, with its assignment and Worker.
    expect(task.activity.map(line => [line.from.kind, line.from.name, line.text, line.assignmentId, line.workerSessionId])).toEqual([
      ['bot', 'Inbox', 'Check the build output.', 'assignment', 'worker'],
      ['worker', 'Check build', 'Found the signing step.', 'assignment', 'worker'],
      ['worker', 'Check build', 'Awaiting approval', 'assignment', 'worker'],
    ]);
    expect(task.activity.map(line => line.from.agent)).toEqual([null, 'codex', 'codex']);
    expect(task.activityMore).toBe(false);
    expect(task.latestUpdate).toBeNull();
    // An older projection without the log: each Worker's latest progress.
    const { activity: _log, ...older } = scene.task as TaskProjection;
    const fallback = taskFromProjection(older as TaskProjection);
    expect(fallback.activity.map(line => line.text)).toEqual(['Awaiting approval']);
    expect(fallback.latestUpdate).toBe('Awaiting approval');
    expect(orderTasks([{ ...task, id: 'done', state: 'done' }, { ...task, id: 'works', state: 'working' }, task]).map(item => item.id)).toEqual(['task', 'works', 'done']);
  });
});

function View({ store, onOpenWorker }: { store: ConversationStore; onOpenWorker: (sessionId: string) => void }) {
  const [pane, setPane] = useState<RightPane>({ kind: 'tasks' });
  return (
    <LocaleProvider>
      <ConversationView store={store} channelId="build" bots={new Map()} pane={pane} onPane={setPane}
                        onOpenWorker={sessionId => onOpenWorker(sessionId)} agentOf={() => 'codex'} />
    </LocaleProvider>
  );
}

describe('Tasks in a conversation', () => {
  it('shows the task, its Worker and progress only in Tasks, and links to the Worker and the origin thread', async () => {
    const store = new ConversationStore(fixtureConversations());
    await act(async () => { await store.loadDirectory(); });
    const onOpenWorker = vi.fn();
    const user = userEvent.setup();
    render(<View store={store} onOpenWorker={onOpenWorker} />);
    const tasks = await screen.findByTestId('status-tasks');
    const card = await within(tasks).findByTestId('task-task');
    expect(card).toHaveTextContent('Verify');
    expect(card).toHaveTextContent('Needs you');
    // Expanded first task: decision, Worker and its activity.
    expect(within(card).getByTestId('task-decision-task')).toHaveTextContent('Allow once');
    expect(within(card).getByTestId('task-activity-task')).toHaveTextContent('Awaiting approval');
    // None of it is in the timeline.
    const timeline = screen.getByTestId('timeline');
    for (const text of ['Verify', 'Check build', 'Awaiting approval']) expect(within(timeline).queryByText(text, { exact: false })).toBeNull();

    await user.click(within(card).getByTestId('task-worker-open-worker'));
    expect(onOpenWorker).toHaveBeenCalledWith('worker');
    await user.click(within(card).getByTestId('task-origin-task'));
    const pane = await screen.findByTestId('thread-pane');
    await within(pane).findByText('Build passed.');
    // The thread has the bot's replies only, no Worker lines.
    for (const text of ['Awaiting approval', 'Check build']) expect(within(pane).queryByText(text, { exact: false })).toBeNull();
  });
});
