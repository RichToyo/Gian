import { describe, expect, it } from 'vitest';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderApp } from './render-app.js';
import { FIXTURE_SCENARIOS } from '../src/scenarios.js';
import { SAMPLE_BOT_SESSION, SAMPLE_WORKER_SESSION, sampleBotsHostData } from '../src/controller/fixture.js';

function sidebar(): HTMLElement {
  return document.querySelector('.sidebar') as HTMLElement;
}

describe('bots (wire.bots_v1)', () => {
  it('lists bots above the conversations; their own chats leave the Task list, their Workers stay', () => {
    renderApp({ scenario: FIXTURE_SCENARIOS['bots']!, viewport: 'wide' });
    const rail = within(sidebar());
    const bots = within(rail.getByTestId('rw-bots'));
    expect(bots.getByText('Bots')).toBeInTheDocument();
    const rows = bots.getAllByRole('button').filter(row => row.classList.contains('rw-bot-row'));
    expect(rows.map(row => row.querySelector('.rw-row-title')?.textContent))
      .toEqual(['Release bot', 'Research bot', 'Inbox bot', 'Ops bot']);
    const release = rows[0]!;
    expect(within(release).getByText('Codex')).toBeInTheDocument();
    expect(within(release).getByText('Needs you')).toBeInTheDocument();
    expect(release.querySelector('.rw-bot-avatar')).toHaveAttribute('data-color', 'teal');
    expect(release.querySelector('.rw-bot-avatar')).toHaveAttribute('data-icon', 'rocket');
    expect(within(rows[1]!).getByText('Running')).toBeInTheDocument();
    expect(within(rows[3]!).getByText('Paused')).toBeInTheDocument();
    // The bot's Task still lists its Workers, never the bot's own chat.
    const taskList = rail.getAllByText('Release bot').filter(node => node.closest('.rw-bots') === null);
    expect(taskList.map(node => node.className)).toEqual(['rw-group-name']);
    expect(rail.getByText('Fix flaky relay test')).toBeInTheDocument();
    expect(rail.getByText('Run release checks')).toBeInTheDocument();
  });

  it('shows the bot chat as IM: no queue, Sent / Working states, notes, and the pill', () => {
    renderApp({ scenario: FIXTURE_SCENARIOS['bots']!, viewport: 'wide' });
    expect(screen.getByTestId('rw-bot-pill')).toHaveTextContent('2 running·1 needs you·watching 3');
    expect(screen.getByText('Bot · Codex')).toBeInTheDocument();
    // The owner's words as bubbles, Gian's deliveries as tagged lines.
    expect(screen.getByText('Can you get 0.7.1 ready to ship today? CI was flaky on the relay test again.')).toBeInTheDocument();
    const lines = screen.getAllByTestId('event-line').map(line => line.textContent);
    expect(lines).toContain('WorkStarted work: Release 0.7.1');
    expect(lines.some(line => line?.startsWith('WorkerFix flaky relay test finished'))).toBe(true);
    // The bot's record: an approval it gave (not in the transcript).
    expect(lines).toContain('ApprovalAllowed Fix flaky relay test: pnpm --filter @gian/host test');
    // A message on its way, and the state under the last delivered one.
    expect(screen.getByText('And ping me before you tag it.')).toBeInTheDocument();
    expect(screen.getByTestId('rw-bot-message-sent')).toHaveTextContent('Sent');
    expect(screen.getByTestId('rw-bot-message-status')).toHaveTextContent('Working on it…');
    expect(document.querySelector('.queue-drawer')).toBeNull();
    expect(screen.queryByTestId('rw-translation-chip')).toBeNull();
    expect(screen.getByRole('textbox', { name: 'Message Release bot…' })).toBeInTheDocument();
  });

  it('a message to the bot shows as Sending, then Sent', async () => {
    const user = userEvent.setup();
    const { controller } = renderApp({ scenario: FIXTURE_SCENARIOS['bots']!, viewport: 'wide' });
    const input = screen.getByRole('textbox', { name: 'Message Release bot…' });
    await user.type(input, 'Tag it after the checks{Enter}');
    expect(input).toHaveValue('');
    expect(screen.getByTestId('rw-bot-message-sending')).toHaveTextContent('Sending…');
    controller.test.resolveNext();
    expect(screen.queryByTestId('rw-bot-message-sending')).toBeNull();
    expect(screen.getAllByTestId('rw-bot-message-sent')).toHaveLength(2);
    expect(screen.getByText('Tag it after the checks')).toBeInTheDocument();
  });

  it('answers the bot\'s question from the card above the composer', async () => {
    const user = userEvent.setup();
    const { controller } = renderApp({ scenario: FIXTURE_SCENARIOS['bots']!, viewport: 'wide' });
    const card = screen.getByTestId('rw-bot-ask-ask-1');
    expect(card).toHaveTextContent('About “Release 0.7.1”');
    await user.click(within(card).getByRole('button', { name: 'Skip notarization' }));
    expect(controller.state.bots?.answering['ask-1']?.phase).toBe('pending');
    controller.test.resolveNext();
    expect(screen.queryByTestId('rw-bot-asks')).toBeNull();
  });

  it('a Worker line opens the Worker, which shows the task as from its bot', async () => {
    const user = userEvent.setup();
    const { controller } = renderApp({ scenario: FIXTURE_SCENARIOS['bots']!, viewport: 'wide' });
    const line = screen.getAllByTestId('event-line').find(node => node.textContent?.startsWith('WorkerFix flaky relay test finished'))!;
    await user.click(line);
    expect(controller.state.view).toEqual({ kind: 'chat', sessionId: SAMPLE_WORKER_SESSION });
    expect(screen.getByTestId('rw-bot-from')).toHaveTextContent('From Release bot');
    expect(screen.getByText(/Fix the flaky relay test in packages/)).toBeInTheDocument();
    // An ordinary chat: no bot pill.
    expect(screen.queryByTestId('rw-bot-pill')).toBeNull();
  });

  it('shows nothing bot-shaped while the Host\'s assistants are off', () => {
    const data = sampleBotsHostData();
    renderApp({
      scenario: { hostData: { 'host-home': { ...data, bots: { ...data.bots!, enabled: false } } },
        view: { kind: 'chat', sessionId: SAMPLE_BOT_SESSION } },
      viewport: 'wide',
    });
    expect(screen.queryByTestId('rw-bots')).toBeNull();
    expect(screen.queryByTestId('rw-bot-pill')).toBeNull();
    // The former bot chat is listed with the other conversations again.
    expect(within(sidebar()).getAllByText('Release bot').length).toBeGreaterThan(0);
  });
});
