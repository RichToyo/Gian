// Tasks-only Worker traffic (SPEC B2 "Tasks and decisions", amendment 4):
// job cards, Worker progress and bot ↔ Worker exchanges show in Status ›
// Tasks and the read-only Worker conversation, never in a channel/DM
// timeline or thread. Tasks link to the Worker and back to the origin.
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { channelScene, conversationScene, threadScenes } from '@gian/shared/bot-channel-fixtures';
import type { JobCard } from '@gian/shared/bot-channel';
import { LocaleProvider } from '../src/i18n/index.js';
import { withoutWorkerTraffic } from '../src/bots/channel/channel-adapter.js';
import { fixtureChannelAdapter } from '../src/bots/channel/fixture-adapter.js';
import { ConversationStore } from '../src/conversations/conversation-store.js';
import { ConversationView, type RightPane } from '../src/conversations/ConversationView.js';
import { WorkerConversation } from '../src/conversations/WorkerConversation.js';
import { fixtureConversations } from '../src/conversations/fixture-conversations.js';
import {
  isLegacyTaskRow, orderTasks, splitLegacyChannel, splitLegacyThread, taskFromLegacyJob, taskFromProjection, tasksFor,
} from '../src/conversations/tasks-model.js';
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
    expect(tasksFor([task], { channelId: 'build' })).toHaveLength(1);
    expect(tasksFor([task], { channelId: 'inbox-dm' })).toHaveLength(0);
  });

  it('lifts 0.7.3 job cards, excerpts, Worker lines and results out of the DM', () => {
    const { page, jobs } = splitLegacyChannel(channelScene);
    expect(jobs.map(job => job.id)).toEqual(['checkout', 'electron', 'docs', 'packaging']);
    expect(page.items.some(isLegacyTaskRow)).toBe(false);
    expect(page.items.map(row => row.id)).toContain('morning');
    const thread = splitLegacyThread(threadScenes.checkout!);
    expect(thread.page.items.some(row => row.kind === 'timeline' || row.kind === 'result')).toBe(false);
    // The bot's own replies and its question card stay in the thread.
    expect(thread.page.items.map(row => row.kind)).toEqual(['reply', 'question', 'reply']);
    expect(thread.activity).toHaveLength(8);

    const live = jobs.find(job => job.id === 'checkout') as JobCard;
    const task = taskFromLegacyJob(live, 'release-captain', 'Release captain', threadScenes.checkout!);
    expect(task.state).toBe('needs_you');
    expect(task.workers.map(worker => worker.sessionId)).toEqual(['worker-safari', 'worker-visual']);
    expect(task.activity[0]).toMatchObject({ from: { kind: 'worker', name: 'Codex' }, text: 'Safari smoke passed.' });
    expect(task.activity.find(line => line.from.kind === 'bot')?.text).toBe('Denied unrestricted network access.');
    expect(orderTasks([taskFromLegacyJob(jobs[2]!, 'b', 'B', null), task]).map(item => item.id)).toEqual(['work-checkout', 'work-docs']);
  });

  it('keeps the production DM adapter free of Worker traffic', async () => {
    const adapter = withoutWorkerTraffic(fixtureChannelAdapter());
    const page = await adapter.channel();
    expect(page.items.filter(row => row.kind === 'job' || row.kind === 'excerpt')).toEqual([]);
    const thread = await adapter.thread('checkout');
    expect(thread.items.filter(row => row.kind === 'timeline' || row.kind === 'result')).toEqual([]);
    expect(thread.items.some(row => row.kind === 'question')).toBe(true);
  });
});

function View({ store, onOpenWorker }: { store: ConversationStore; onOpenWorker: (sessionId: string) => void }) {
  const [pane, setPane] = useState<RightPane>({ kind: 'status' });
  return (
    <LocaleProvider>
      <ConversationView store={store} channelId="build" bots={new Map()} pane={pane} onPane={setPane}
                        onOpenWorker={sessionId => onOpenWorker(sessionId)} agentOf={() => 'codex'} />
    </LocaleProvider>
  );
}

describe('Status › Tasks in a conversation', () => {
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

  it('opens a Worker conversation read-only, with links back', async () => {
    const user = userEvent.setup();
    const onOpenTask = vi.fn();
    const onOpenOrigin = vi.fn();
    render(
      <LocaleProvider>
        <WorkerConversation title="Check build" botName="Inbox" agent={null} state="waiting" onOpenTask={onOpenTask} onOpenOrigin={onOpenOrigin}>
          <p>Awaiting approval</p>
        </WorkerConversation>
      </LocaleProvider>,
    );
    const view = screen.getByTestId('worker-conversation');
    expect(within(view).queryByRole('textbox')).toBeNull();
    expect(within(view).getByTestId('worker-readonly')).toHaveTextContent('Internal and read-only');
    await user.click(within(view).getByRole('button', { name: /Back to the task/ }));
    await user.click(within(view).getByRole('button', { name: /thread it started in/ }));
    await waitFor(() => expect(onOpenOrigin).toHaveBeenCalled());
    expect(onOpenTask).toHaveBeenCalled();
  });
});
