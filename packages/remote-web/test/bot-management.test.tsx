import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderApp } from './render-app.js';
import { FIXTURE_SCENARIOS } from '../src/scenarios.js';
import { SAMPLE_BOT_SESSION, SAMPLE_WORKER_SESSION } from '../src/controller/fixture.js';
import { createConnectorCredential } from '../src/controller/connector-credential.js';

const methods = (controller: { test: { botCommands(): Array<{ method: string }> } }) =>
  controller.test.botCommands().map(call => call.method);

describe('bot management capability gate', () => {
  it('a Host without wire.bot_management_v1 looks as before: no manage, new or details entry', () => {
    const { controller } = renderApp({ scenario: FIXTURE_SCENARIOS['bots']!, viewport: 'wide' });
    expect(screen.getByTestId('rw-bots')).toBeInTheDocument();
    expect(screen.queryByTestId('rw-bots-manage')).toBeNull();
    expect(screen.queryByTestId('rw-bots-new')).toBeNull();
    expect(screen.queryByTestId('rw-bot-details')).toBeNull();
    // Crafted navigation does nothing either.
    controller.actions.openBots?.();
    controller.actions.openBot?.('bot-release');
    controller.actions.openNewBot?.();
    expect(controller.state.view).toEqual({ kind: 'chat', sessionId: SAMPLE_BOT_SESSION });
    expect(controller.test.botCommands()).toEqual([]);
  });

  it('a Host with bot management offers it from the rail and the bot chat', async () => {
    const user = userEvent.setup();
    const { controller } = renderApp({ scenario: FIXTURE_SCENARIOS['bots-manage']!, viewport: 'wide' });
    expect(screen.getByTestId('rw-bots-manage')).toBeInTheDocument();
    expect(screen.getByTestId('rw-bots-new')).toBeInTheDocument();
    await user.click(screen.getByTestId('rw-bot-details'));
    expect(controller.state.view).toEqual({ kind: 'bot', botId: 'bot-release', tab: 'activity', from: 'chat' });
    // Back returns to the bot's chat.
    await user.click(screen.getByRole('button', { name: 'Back' }));
    expect(controller.state.view).toEqual({ kind: 'chat', sessionId: SAMPLE_BOT_SESSION });
  });
});

describe('bots list and picker', () => {
  it('lists every bot with its status and opens one; the picker switches bots', async () => {
    const user = userEvent.setup();
    const { controller } = renderApp({ scenario: FIXTURE_SCENARIOS['bots-list']!, viewport: 'wide' });
    const cards = document.querySelectorAll('.rw-bm-card');
    expect(Array.from(cards).map(card => card.querySelector('.rw-bm-card-name')?.textContent))
      .toEqual(['Release bot', 'Research bot', 'Inbox bot', 'Ops bot']);
    expect(within(cards[0] as HTMLElement).getByText('Needs you')).toBeInTheDocument();
    expect(within(cards[3] as HTMLElement).getByText('Paused')).toBeInTheDocument();
    await user.click(cards[0] as HTMLElement);
    expect(controller.state.view).toEqual({ kind: 'bot', botId: 'bot-release', tab: 'activity', from: 'bots' });
    await user.click(screen.getByRole('button', { name: 'Release bot — switch bot' }));
    const menu = screen.getByRole('menu');
    await user.click(within(menu).getByRole('menuitem', { name: /Inbox bot/ }));
    expect(controller.state.view).toMatchObject({ kind: 'bot', botId: 'bot-inbox', tab: 'activity' });
  });
});

describe('bot activity', () => {
  it('shows questions, active and finished work with paging, and opens a Worker', async () => {
    const user = userEvent.setup();
    const { controller } = renderApp({ scenario: FIXTURE_SCENARIOS['bot-activity']!, viewport: 'wide' });
    expect(within(screen.getByTestId('rw-bm-asks')).getByText(/Notarization needs the Apple ID password/)).toBeInTheDocument();
    const active = await screen.findByTestId('rw-bm-work-job-release');
    expect(active).toHaveTextContent('Step 3 of 4 · Sign and notarize');
    const finished = screen.getByTestId('rw-bm-work-finished');
    await waitFor(() => expect(within(finished).getAllByRole('listitem')).toHaveLength(3));
    await user.click(within(finished).getByRole('button', { name: 'Show older work' }));
    await waitFor(() => expect(within(finished).getAllByRole('listitem')).toHaveLength(5));
    expect(within(finished).queryByRole('button', { name: 'Show older work' })).toBeNull();
    // Expand a piece of work, then open one of its Workers.
    await user.click(within(active).getByRole('button', { expanded: false }));
    expect(active).toHaveTextContent('Signed, notarized 0.7.1 build');
    await user.click(within(screen.getByTestId('rw-bm-workers')).getByRole('button', { name: 'Open Worker Fix flaky relay test' }));
    expect(controller.state.view).toEqual({ kind: 'chat', sessionId: SAMPLE_WORKER_SESSION });
  });

  it('pauses and resumes without asking', async () => {
    const user = userEvent.setup();
    const { controller } = renderApp({ scenario: FIXTURE_SCENARIOS['bot-activity']!, viewport: 'wide' });
    await user.click(within(screen.getByTestId('rw-bm-status')).getByRole('button', { name: 'Pause' }));
    await waitFor(() => expect(controller.state.bots?.bots[0]?.state).toBe('paused'));
    expect(controller.test.botCommands().find(call => call.method === 'bots.pause')?.params).toEqual({ bot_id: 'bot-release', paused: true });
    await user.click(within(screen.getByTestId('rw-bm-status')).getByRole('button', { name: 'Resume' }));
    await waitFor(() => expect(controller.state.bots?.bots[0]?.state).toBe('idle'));
  });
});

describe('bot settings', () => {
  it('sends only what changed; the Agent is locked while the bot works', async () => {
    const user = userEvent.setup();
    const { controller } = renderApp({ scenario: FIXTURE_SCENARIOS['bot-settings']!, viewport: 'wide' });
    const name = await screen.findByLabelText('Name');
    expect(name).toHaveValue('Release bot');
    expect((screen.getByLabelText('Charter') as HTMLTextAreaElement).value).toContain('Ship Gian releases');
    expect(screen.getByRole('radio', { name: 'Claude' })).toBeDisabled();
    expect(screen.getByText('The Agent can change once the bot is idle and its Workers have finished.')).toBeInTheDocument();
    await user.clear(name);
    await user.type(name, 'Ship bot');
    await user.click(screen.getByRole('radio', { name: 'Indigo' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText('Saved');
    const update = controller.test.botCommands().find(call => call.method === 'bots.update');
    expect(update?.params).toEqual({ bot_id: 'bot-release', name: 'Ship bot', color: 'indigo' });
    expect(controller.state.bots?.bots[0]?.name).toBe('Ship bot');
  });

  it('changes the Agent of an idle bot and resets its model and effort', async () => {
    const user = userEvent.setup();
    const scenario = FIXTURE_SCENARIOS['bot-settings']!;
    const { controller } = renderApp({ scenario: { ...scenario, view: { kind: 'bot', botId: 'bot-inbox', tab: 'settings' } }, viewport: 'wide' });
    await screen.findByLabelText('Name');
    expect(screen.getByRole('radio', { name: 'Codex' })).toBeEnabled();
    await user.click(screen.getByRole('radio', { name: 'Codex' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText('Saved');
    expect(controller.test.botCommands().find(call => call.method === 'bots.update')?.params)
      .toEqual({ bot_id: 'bot-inbox', agent_id: 'agent-codex' });
  });

  it('shows the Host refusal when the Agent cannot change', async () => {
    const user = userEvent.setup();
    const { controller } = renderApp({ scenario: { ...FIXTURE_SCENARIOS['bot-settings']!,
      view: { kind: 'bot', botId: 'bot-inbox', tab: 'settings' } }, viewport: 'wide' });
    await screen.findByLabelText('Name');
    await user.click(screen.getByRole('radio', { name: 'Codex' }));
    controller.test.failNextBotCommand('PRECONDITION_FAILED', 'A Worker is still running.');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(controller.test.botCommands().map(call => call.method)).toContain('bots.update'));
    expect(await screen.findByRole('alert')).toHaveTextContent('A Worker is still running.');
  });
});

describe('destructive actions ask first', () => {
  it('delete needs a confirmation; Cancel sends nothing; the bot then leaves the list', async () => {
    const user = userEvent.setup();
    const { controller } = renderApp({ scenario: FIXTURE_SCENARIOS['bot-settings']!, viewport: 'wide' });
    const danger = await screen.findByTestId('rw-bm-danger');
    await user.click(within(danger).getByRole('button', { name: 'Delete bot' }));
    const confirm = screen.getByTestId('rw-bm-delete-confirm');
    expect(confirm).toHaveAttribute('role', 'alertdialog');
    expect(confirm).toHaveTextContent('Its conversation and Worker history stay on the computer.');
    // Focus starts on Cancel so Enter never deletes by accident.
    expect(within(confirm).getByRole('button', { name: 'Cancel' })).toHaveFocus();
    await user.click(within(confirm).getByRole('button', { name: 'Cancel' }));
    expect(methods(controller)).not.toContain('bots.delete');
    await user.click(within(danger).getByRole('button', { name: 'Delete bot' }));
    await user.click(within(screen.getByTestId('rw-bm-delete-confirm')).getByRole('button', { name: 'Delete bot' }));
    await waitFor(() => expect(controller.state.view).toEqual({ kind: 'bots' }));
    expect(controller.test.botCommands().filter(call => call.method === 'bots.delete')).toEqual([
      { method: 'bots.delete', params: { bot_id: 'bot-release' } },
    ]);
    expect(controller.state.bots?.bots.map(bot => bot.id)).not.toContain('bot-release');
  });

  it('revoking a connector needs a confirmation', async () => {
    const user = userEvent.setup();
    const { controller } = renderApp({ scenario: FIXTURE_SCENARIOS['bot-connectors']!, viewport: 'wide' });
    await user.click(await screen.findByRole('button', { name: 'Revoke GitHub releases' }));
    const confirm = screen.getByTestId('rw-bm-revoke-confirm');
    expect(confirm).toHaveTextContent('Its credential stops working right away.');
    expect(methods(controller)).not.toContain('bots.connectors.revoke');
    await user.click(within(confirm).getByRole('button', { name: 'Revoke' }));
    await waitFor(() => expect(screen.queryByText('GitHub releases')).toBeNull());
    expect(methods(controller)).toContain('bots.connectors.revoke');
  });

  it('leaving a memory edit with changes asks first', async () => {
    const user = userEvent.setup();
    renderApp({ scenario: FIXTURE_SCENARIOS['bot-memory']!, viewport: 'wide' });
    await user.click(await screen.findByRole('button', { name: 'people.md' }));
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    await user.type(screen.getByLabelText('Markdown'), 'More.');
    await user.click(screen.getByRole('button', { name: 'All files' }));
    expect(screen.getByRole('alertdialog', { name: 'Discard changes' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect((screen.getByLabelText('Markdown') as HTMLTextAreaElement).value).toContain('More.');
  });
});

describe('create bot', () => {
  it('creates a bot from the form and opens its page', async () => {
    const user = userEvent.setup();
    const { controller } = renderApp({ scenario: FIXTURE_SCENARIOS['bot-new']!, viewport: 'wide' });
    const create = screen.getByRole('button', { name: 'Create bot' });
    expect(create).toBeDisabled();
    await user.type(screen.getByLabelText('Name'), 'Docs bot');
    await user.type(screen.getByLabelText('Charter'), 'Keep the docs current.');
    await user.click(screen.getByRole('radio', { name: 'Claude' }));
    await user.click(screen.getByRole('button', { name: 'More icons' }));
    await user.click(screen.getByRole('radio', { name: 'book open' }));
    await user.click(create);
    await waitFor(() => expect(controller.state.view.kind).toBe('bot'));
    const call = controller.test.botCommands().find(entry => entry.method === 'bots.create');
    expect(call?.params).toEqual({ name: 'Docs bot', agent_id: 'agent-claude', icon: 'book-open', color: 'plum',
      instructions: 'Keep the docs current.', workspace_id: 'ws-1' });
    expect(await screen.findByText(/conversation is starting/)).toBeInTheDocument();
  });
});

describe('bot memory', () => {
  it('lists, reads and saves a Markdown file', async () => {
    const user = userEvent.setup();
    const { controller } = renderApp({ scenario: FIXTURE_SCENARIOS['bot-memory']!, viewport: 'wide' });
    const list = await screen.findByTestId('rw-bm-memory');
    await waitFor(() => expect(within(list).getAllByRole('listitem').map(item => item.textContent))
      .toEqual(['notes/0.7.1.md', 'people.md', 'release-checklist.md']));
    await user.click(within(list).getByRole('button', { name: 'release-checklist.md' }));
    const file = await screen.findByTestId('rw-bm-memory-file');
    expect(await within(file).findByRole('heading', { name: 'Release checklist' })).toBeInTheDocument();
    await user.click(within(file).getByRole('button', { name: 'Edit' }));
    const editor = within(file).getByLabelText('Markdown');
    await user.type(editor, '5. Post in #releases');
    await user.click(within(file).getByRole('button', { name: 'Save' }));
    await within(file).findByText('Saved');
    const write = controller.test.botCommands().find(call => call.method === 'bots.memory.write');
    expect((write?.params as { content: string }).content).toMatch(/\*\*Ask before tagging\*\*\n5\. Post in #releases$/);
  });
});

describe('bot connectors', () => {
  it('makes the credential locally, sends only its digest and shows it once', async () => {
    const user = userEvent.setup();
    const { controller } = renderApp({ scenario: FIXTURE_SCENARIOS['bot-connectors']!, viewport: 'wide' });
    await screen.findByText('Crash reports');
    await user.click(screen.getByRole('button', { name: 'Add connector' }));
    await user.type(screen.getByLabelText('Name'), 'Calendar');
    await user.click(screen.getByRole('checkbox', { name: /Wake the bot/ }));
    await user.click(screen.getByRole('button', { name: 'Create connector' }));
    const shown = await screen.findByTestId('rw-bm-credential-value');
    const credential = shown.textContent ?? '';
    expect(credential).toMatch(/^pa1_[A-Za-z0-9_-]{43}$/);
    const call = controller.test.botCommands().find(entry => entry.method === 'bots.connectors.create');
    expect(call?.params).toEqual({ bot_id: 'bot-release', name: 'Calendar', wake: false,
      credential_digest: createHash('sha256').update(credential).digest('hex') });
    expect(JSON.stringify(controller.test.botCommands())).not.toContain(credential);
    await waitFor(() => expect(screen.getByText('Calendar')).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: 'Done, I saved it' }));
    expect(screen.queryByTestId('rw-bm-credential')).toBeNull();
  });

  it('retries a registration whose outcome is unknown with the same command and input', async () => {
    const user = userEvent.setup();
    const { controller } = renderApp({ scenario: FIXTURE_SCENARIOS['bot-connectors']!, viewport: 'wide' });
    await screen.findByText('Crash reports');
    await user.click(screen.getByRole('button', { name: 'Add connector' }));
    await user.type(screen.getByLabelText('Name'), 'Calendar');
    controller.test.failNextBotCommand('UNKNOWN_OUTCOME');
    await user.click(screen.getByRole('button', { name: 'Create connector' }));
    await user.click(await screen.findByRole('button', { name: 'Try again' }));
    await screen.findByTestId('rw-bm-credential-value');
    const creates = controller.test.botCommands().filter(entry => entry.method === 'bots.connectors.create');
    expect(creates).toHaveLength(2);
    expect(creates[1]).toEqual(creates[0]);
    expect(creates[0]?.commandId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('credential format and digest follow the contract', async () => {
    const { credential, digest } = await createConnectorCredential(bytes => bytes.fill(255));
    expect(credential).toBe(`pa1_${'_'.repeat(42)}8`);
    expect(digest).toBe(createHash('sha256').update(credential).digest('hex'));
  });
});

describe('narrow layout', () => {
  it('opens a bot page full-screen and goes back to the list', async () => {
    const user = userEvent.setup();
    const { controller } = renderApp({ scenario: FIXTURE_SCENARIOS['bot-activity']!, viewport: 'narrow' });
    expect(document.querySelector('.rw-page[data-page="bot"]')).not.toBeNull();
    expect(screen.getByRole('tab', { name: 'Activity' })).toHaveAttribute('aria-selected', 'true');
    await user.click(screen.getByRole('tab', { name: 'Memory' }));
    expect(controller.state.view).toMatchObject({ tab: 'memory' });
    await user.click(screen.getByRole('button', { name: 'Back' }));
    expect(controller.state.view).toEqual({ kind: 'bots' });
    expect(document.querySelector('.rw-page[data-page="bots"]')).not.toBeNull();
  });
});
