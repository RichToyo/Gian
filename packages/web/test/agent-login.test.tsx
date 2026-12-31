// Log in for an Agent with more than one kind of account (MiniMax Code's
// regions, ZCode's providers): one question first, and never a login for
// another account than the one somebody chose. The answers are the ones both
// Hosts gave (fixtures/agent-login-host.json).
import { useEffect, useState } from 'react';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentLoginTerminal } from '../src/agents/AgentLoginTerminal.js';
import { loginCommand } from '../src/agents/login-support.js';
import { officialAgent } from '../src/agents/official-agents.js';
import type { TerminalWire } from '../src/components/terminal-wire.js';
import type { GianWs } from '../src/ws.js';
import recorded from './fixtures/agent-login-host.json';
import { renderWithOperations, type FakeOperationTransport } from './operation-test-utils.js';

// The screen itself is xterm's; what it asks of its wire is what counts here.
vi.mock('../src/components/Terminal.js', () => ({
  Terminal: function Screen({ wire }: { wire: TerminalWire }) {
    useEffect(() => {
      const off = wire.subscribe({ onChunk: () => {}, onReplay: () => {} });
      if (wire.spawn) wire.spawn(90, 22); else wire.requestReplay();
      return off;
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    return <div data-testid="screen" />;
  },
}));

const MINIMAX = 'io.minimax.code';
const ZCODE = 'com.zhipu.zcode';
type Answer = { status: number; type: string; body: string };
const host = recorded as unknown as { choices: Record<string, string[]>; answers: Record<string, Answer>; older: Answer };
const say = ({ status, type, body }: Answer) => new Response(body, { status, headers: { 'content-type': type } });

const fetched = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
beforeEach(() => { fetched.mockReset(); vi.stubGlobal('fetch', fetched); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

/** The Host's answer to a login it starts carries the id it was asked with. */
const starts = () => fetched.mockImplementation(async (_url, init) => {
  const { term_id } = JSON.parse(String(init.body)) as { term_id: string };
  return say({ ...host.answers.started!, body: JSON.stringify({ ...JSON.parse(host.answers.started!.body), term_id }) });
});

function open(pluginId: string, name = officialAgent(pluginId)!.name) {
  const lines: Array<{ type: string; [key: string]: unknown }> = [];
  const ws = {
    send: (message: { type: string }) => { lines.push(message); },
    getState: () => 'open', onMessage: () => () => {}, onState: () => () => {},
  } as unknown as GianWs;
  const onClose = vi.fn();
  const view = renderWithOperations(
    <AgentLoginTerminal ws={ws} agentId="a1" agentName={name} homePath="/home/me/.own" pluginId={pluginId} cliPath="/bin/own cli" termId="login-1" onClose={onClose} />,
  );
  const sent = () => [...(view.transport as FakeOperationTransport).sent, ...lines] as Array<{ type: string; [key: string]: unknown }>;
  // The dialog goes, the app stays.
  const leave = () => view.rerender(<></>);
  return { ...view, leave, onClose, types: () => sent().map(message => message.type), sent };
}
const question = () => screen.getByTestId('agent-login-question');
const pick = (name: string) => fireEvent.click(within(question()).getByRole('radio', { name }));
const logIn = () => fireEvent.click(screen.getByTestId('agent-login-start'));
const problem = () => screen.findByTestId('agent-login-problem');

describe('the question', () => {
  it.each([
    [MINIMAX, 'MiniMax has separate accounts for China and the rest of the world. Which one is yours?', ['Global account', 'China account', 'Leave it to MiniMax Code']],
    [ZCODE, 'ZCode signs in with a Z.ai or a BigModel account. Which one is yours?', ['Z.ai', 'BigModel', 'Leave it to ZCode']],
  ])('is asked for %s before anything starts, with nothing chosen beforehand', (id, sentence, choices) => {
    const { types, onClose } = open(id);
    expect(question()).toHaveTextContent(sentence);
    const radios = within(question()).getAllByRole('radio');
    expect(radios.map(radio => radio.closest('label')!.querySelector('.ui-check-words > span')!.textContent)).toEqual(choices);
    for (const radio of radios) { expect(radio).not.toBeChecked(); expect(radio.closest('label')!.querySelector('.ui-check-help')).not.toBeEmptyDOMElement(); }
    expect(screen.getByTestId('agent-login-start')).toBeDisabled();
    fireEvent.keyDown(question(), { key: 'Enter' });
    fireEvent.submit(question());
    expect(screen.queryByTestId('screen')).toBeNull();
    fireEvent.click(within(question()).getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalledOnce();
    expect(fetched).not.toHaveBeenCalled();
    expect(types()).toEqual([]);
  });

  it('offers what the Host takes, and nothing else', () => {
    expect(host.choices[MINIMAX]).toHaveLength(2);
    expect(host.choices[ZCODE]).toHaveLength(2);
    for (const [id, choices] of Object.entries(host.choices)) expect(officialAgent(id)?.loginChoices ?? [], id).toEqual(choices);
  });

  it.each(['claude', 'codex', 'kimi', 'grok', 'com.example.own'])('is not asked for %s, which logs in as before', id => {
    const { sent } = open(id, 'My agent');
    expect(screen.queryByTestId('agent-login-question')).toBeNull();
    expect(screen.getByTestId('screen')).toBeInTheDocument();
    expect(sent()).toEqual([{ type: 'term:spawn', request_id: expect.any(String), term_id: 'login-1', cols: 90, rows: 22, target: { kind: 'agent_cli', agent_id: 'a1', action: 'login' } }]);
    expect(screen.getByRole('dialog')).toHaveTextContent(/^Log in to My agentThe login command uses this Agent HOME: \/home\/me\/\.own/);
  });
});

describe('Log in', () => {
  it.each([
    [MINIMAX, 'Global account', 'global'], [MINIMAX, 'China account', 'cn'], [ZCODE, 'Z.ai', 'zai'], [ZCODE, 'BigModel', 'bigmodel'],
  ])('of %s for “%s” starts the login for it and shows its terminal', async (id, name, variant) => {
    starts();
    const { types } = open(id);
    pick(name);
    logIn();
    expect(await screen.findByTestId('screen')).toBeInTheDocument();
    expect(fetched.mock.calls.map(([url, init]) => [init.method, url, JSON.parse(String(init.body))]))
      .toEqual([['POST', '/api/agents/a1/login-terminal', { term_id: 'login-1', variant }]]);
    // A second start would replace the login that runs. The terminal asks in an effect, after it is shown.
    await waitFor(() => expect(types()).toEqual(['term:replay-request']));
    expect(screen.getByRole('dialog')).toHaveTextContent(`You chose ${name}. The login command uses this Agent HOME: /home/me/.own`);
    expect(screen.queryByTestId('agent-login-question')).toBeNull();
  });

  it.each([MINIMAX, ZCODE])('without a choice leaves it to %s, exactly as before', id => {
    const { sent } = open(id);
    pick(`Leave it to ${officialAgent(id)!.name}`);
    logIn();
    expect(fetched).not.toHaveBeenCalled();
    expect(sent()).toEqual([{ type: 'term:spawn', request_id: expect.any(String), term_id: 'login-1', cols: 90, rows: 22, target: { kind: 'agent_cli', agent_id: 'a1', action: 'login' } }]);
    expect(screen.getByRole('dialog')).not.toHaveTextContent('You chose');
  });

  it('is asked for once, and nothing can be changed while it starts', async () => {
    let answer!: (response: Response) => void;
    fetched.mockReturnValue(new Promise(resolve => { answer = resolve; }));
    const { onClose } = open(MINIMAX);
    pick('China account');
    logIn();
    logIn();
    fireEvent.submit(question());
    expect(screen.getByTestId('agent-login-start')).toHaveAttribute('aria-busy', 'true');
    expect(within(question()).getByRole('radio', { name: 'Global account' })).toBeDisabled();
    fireEvent.keyDown(question(), { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    expect(fetched).toHaveBeenCalledOnce();
    await act(async () => answer(say({ ...host.answers.started!, body: '{"term_id":"login-1","alive":true}' })));
    expect(await screen.findByTestId('screen')).toBeInTheDocument();
  });

  it('ends with the dialog', async () => {
    starts();
    const { types, leave } = open(ZCODE);
    pick('Z.ai');
    logIn();
    await screen.findByTestId('screen');
    leave();
    expect(types().filter(type => type === 'term:close')).toHaveLength(1);
  });

  it('ends also when the page was left while it started', async () => {
    let answer!: (response: Response) => void;
    fetched.mockReturnValue(new Promise(resolve => { answer = resolve; }));
    const { transport, leave } = open(MINIMAX);
    pick('Global account');
    logIn();
    leave();
    // Closing one that isn't there yet would leave it running.
    expect(transport.sent).toEqual([]);
    await act(async () => answer(say({ ...host.answers.started!, body: '{"term_id":"login-1","alive":true}' })));
    await waitFor(() => expect(transport.sent.map(message => message.type)).toEqual(['term:close']));
  });
});

describe('the focus', () => {
  function Page() {
    const [open, setOpen] = useState(false);
    const ws = { send: () => {}, getState: () => 'open', onMessage: () => () => {}, onState: () => () => {} } as unknown as GianWs;
    return (
      <>
        <button type="button">Before</button>
        <button type="button" onClick={() => setOpen(true)}>Open</button>
        {open && <AgentLoginTerminal ws={ws} agentId="a1" agentName="Mine" homePath="/home/me/.own" pluginId={MINIMAX} cliPath="/bin/own" termId="login-1" onClose={() => setOpen(false)} />}
      </>
    );
  }
  it.each(['Global account', 'Leave it to MiniMax Code'])('is back on what opened it after a login for “%s”', async name => {
    starts();
    renderWithOperations(<Page />);
    const opener = screen.getByRole('button', { name: 'Open' });
    opener.focus();
    fireEvent.click(opener);
    pick(name);
    screen.getByTestId('agent-login-start').focus();
    logIn();
    await screen.findByTestId('screen');
    const close = screen.getByRole('button', { name: 'Close terminal' });
    close.focus();
    fireEvent.click(close);
    await waitFor(() => expect(opener).toHaveFocus());
  });
});

describe('a Host that starts none', () => {
  it.each([
    [MINIMAX, 'China account', "MINIMAX_DATA_DIR='/home/me/.own' '/bin/own cli' login --region cn"],
    [ZCODE, 'BigModel', "HOME='/home/me' '/bin/own cli' login bigmodel"],
  ])('from before this choice: starts no other login of %s, says so and gives the command', async (id, name, command) => {
    fetched.mockImplementation(async () => say(host.older));
    const { types, leave } = open(id);
    pick(name);
    logIn();
    expect(await problem()).toHaveTextContent('Gian’s Host is from before this choice, so no login was started. Until it is updated, run this in Terminal:');
    expect((await problem()).querySelector('code')).toHaveTextContent(command);
    expect(within(await problem()).getByRole('button', { name: 'Copy' })).toBeEnabled();
    expect(within(question()).getByRole('radio', { name })).toBeChecked();
    // The command is for the account it was asked for.
    pick(`Leave it to ${officialAgent(id)!.name}`);
    expect(screen.queryByTestId('agent-login-problem')).toBeNull();
    leave();
    expect(types()).toEqual([]);
  });

  it.each([
    ['405', { status: 405, type: 'text/plain', body: 'Method Not Allowed\n' }],
    ['the app’s own page', { status: 200, type: 'text/html', body: '<!doctype html>' }],
    ['an empty answer', { status: 200, type: 'application/json', body: '{}' }],
  ])('takes %s for the same', async (_, answer) => {
    fetched.mockImplementation(async () => say(answer));
    open(MINIMAX);
    pick('Global account');
    logIn();
    expect(await problem()).toHaveTextContent('Gian’s Host is from before this choice');
    expect(screen.queryByTestId('screen')).toBeNull();
  });

  it('says in its own words that it doesn’t know the account', async () => {
    fetched.mockImplementation(async () => say(host.answers.refused!));
    const { types, leave } = open(ZCODE);
    pick('Z.ai');
    logIn();
    expect(await problem()).toHaveTextContent('Gian’s Host doesn’t know this account for ZCode, so no login was started.');
    leave();
    expect(types()).toEqual([]);
  });

  it.each(['notFound', 'notReady', 'disabled'])('gives the Host’s reason (%s), keeps the choice and tries again', async key => {
    fetched.mockImplementation(async () => say(host.answers[key]!));
    const { types } = open(MINIMAX);
    pick('China account');
    logIn();
    expect(await problem()).toHaveTextContent(`No login was started. ${(JSON.parse(host.answers[key]!.body) as { message: string }).message}`);
    expect(within(question()).getByRole('radio', { name: 'China account' })).toBeChecked();
    expect(types()).toEqual([]);
    starts();
    logIn();
    expect(await screen.findByTestId('screen')).toBeInTheDocument();
  });

  it('out of reach: says so, and closes what may have started all the same', async () => {
    fetched.mockRejectedValue(new TypeError('Failed to fetch'));
    const { types, leave } = open(MINIMAX);
    pick('Global account');
    logIn();
    expect(await problem()).toHaveTextContent('Gian’s Host gave no clear answer, so the login may not have started. Log in starts it again.');
    leave();
    expect(types()).toEqual(['term:close']);
  });

  it('without an answer: doesn’t claim that nothing was started', async () => {
    vi.useFakeTimers();
    fetched.mockReturnValue(new Promise(() => {}));
    const { types, leave } = open(MINIMAX);
    pick('Global account');
    logIn();
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(screen.getByTestId('agent-login-problem')).toHaveTextContent('Gian’s Host gave no clear answer');
    leave();
    expect(types()).toEqual(['term:close']);
  });
});

describe('the command for Terminal', () => {
  const agent = (pluginId: string, path: string, cli: string | null = '/bin/cli') => ({ pluginId, home: { path }, cli: { path: cli } });
  it('gives ZCode the folder its own one is in, as Gian does', () => {
    expect(loginCommand(agent(ZCODE, "/home/it's me/.zcode/", '/managed/zcode.cjs'), 'zai')).toBe("HOME='/home/it'\\''s me' node '/managed/zcode.cjs' login zai");
    expect(loginCommand(agent(ZCODE, '/.zcode'), 'zai')).toBe("HOME='/' '/bin/cli' login zai");
  });
  it('is none without a CLI', () => { expect(loginCommand(agent(MINIMAX, '/home/me/.minimax', null), 'cn')).toBeNull(); });
});
