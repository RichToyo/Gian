/**
 * What the Connectors page knows, read from the Host: the registry, checks and
 * tests with the answers the Host's own tests wrote, commands as words, and what
 * a bot goes without.
 */
import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  addMcpServer, buildConnectors, checkConnector, isMcpOn, joinCommand, readHealth, refreshRegistry, setBrowserUseEnabled, setMcpEnabled, setMcpOn,
  splitCommand, testConnector, updateMcpServer, useBotMcpOptOuts, useBrowserUseStatus, useConnectors, useMcpRegistry, useProbe,
} from '../src/connectors8/connectors-adapter.js';
import type { ConnectorHealthApiResponse } from '../src/api.js';
import { createBotConnector, rotateBotConnector, type BotView } from '../src/bots/bots-client.js';
import { snippet } from '../src/connectors8/inbound.js';
import { HOST_ANSWERS, type ConnectorsHost } from './fixtures/connectors-host.js';
import { asked, command, connectorsHost, server } from './connectors-page-utils.js';

const answer = (key: string) => HOST_ANSWERS[key] as unknown as ConnectorHealthApiResponse;
const NONE: never[] = [];
/** One connector as the page has it. */
const known = async (id: string) => {
  const { result } = renderHook(() => ({ entry: useConnectors(NONE).find(entry => entry.id === id)!, probe: useProbe(id) }));
  await waitFor(() => expect(result.current.entry).toBeDefined());
  return result;
};
let host: ConnectorsHost;
beforeEach(() => { host = connectorsHost(); });

describe('the registry', () => {
  it('is read when a page with it opens, with Gian’s own tools', async () => {
    host.servers = [server('docs', 'Docs')];
    const { result } = renderHook(() => useMcpRegistry());
    await waitFor(() => expect(result.current.records.map(record => record.name)).toEqual(['Docs']));
    expect(result.current.builtin?.tools.map(tool => tool.name)).toEqual(host.builtinMethods);
    expect(asked(host, 'GET')).toContain('GET /api/connectors');
  });

  it('keeps a command as the words it was typed as, and gives the Host the same', async () => {
    const saved = await addMcpServer({ name: 'Notes', mcp: { transport: 'stdio', command: '/opt/tools/search-mcp', args: ['--folder', '/data/my notes'], envKeys: ['TOKEN'] } });
    expect(host.requests.find(request => request.method === 'POST')?.body).toEqual({
      name: 'Notes', description: '', icon: '', transport: 'stdio', command: '/opt/tools/search-mcp', args: ['--folder', '/data/my notes'], url: '', env_keys: ['TOKEN'],
    });
    expect(buildConnectors([saved], []).at(-1)!.mcp).toMatchObject({ command: '/opt/tools/search-mcp', args: ['--folder', '/data/my notes'] });
  });

  it('shows a change at once and goes back when the Host says no', async () => {
    host.servers = [server('docs', 'Docs')];
    const { result } = renderHook(() => useMcpRegistry());
    await waitFor(() => expect(result.current.records).toHaveLength(1));
    host.fail.set('PATCH /api/connectors/docs', { status: 409, body: { error: 'in use' } });
    let save!: Promise<void>;
    act(() => { save = setMcpEnabled('docs', false); save.catch(() => undefined); });
    expect(result.current.records[0]!.enabled).toBe(false);
    await act(() => expect(save).rejects.toThrow('in use'));
    expect(result.current.records[0]!.enabled).toBe(true);
  });
});

describe('a command line', () => {
  it.each([
    ['/opt/tools/mcp --stdio', ['/opt/tools/mcp', '--stdio']],
    ['  mcp   "two words"  ', ['mcp', 'two words']],
    [`mcp --folder '/data/my notes' ""`, ['mcp', '--folder', '/data/my notes', '']],
    ['mcp /data/my\\ notes "say \\"hi\\""', ['mcp', '/data/my notes', 'say "hi"']],
    ['mcp $HOME | tee', ['mcp', '$HOME', '|', 'tee']],
    ['', []],
  ])('%s', (line, words) => { expect(splitCommand(line)).toEqual(words); });

  it('with an open quote is not one', () => { expect(splitCommand(`mcp 'two words`)).toBeNull(); });

  it.each([[['mcp', 'two words', "it's", '', '--a=b']], [['/data/my notes/mcp']], [['a\\b', '"x"', '$HOME', 'a|b']]])('%j comes back as it went', words => {
    expect(splitCommand(joinCommand(words[0], words.slice(1)))).toEqual(words);
  });
});

describe('health, with the Host’s own answers', () => {
  it.each([
    ['health_command', { state: 'found' }],
    ['test_command', { state: 'alive' }],
    ['health_http', { state: 'alive' }],
    ['health_command_missing', { state: 'unreachable', reason: 'not_found' }],
    ['test_command_exited', { state: 'unreachable', reason: 'exited', exitCode: 3 }],
    ['health_http_refused', { state: 'unreachable', reason: 'refused' }],
    ['health_http_sign_in', { state: 'unreachable', reason: 'http_status', httpStatus: 401 }],
    ['health_http_certificate', { state: 'unreachable', reason: 'certificate' }],
    ['health_http_misconfigured', { state: 'misconfigured' }],
    ['health_disabled', { state: 'disabled' }],
  ])('%s', (key, expected) => {
    const health = readHealth(answer(key));
    expect(health).toMatchObject(expected);
    expect(health.checkedAt).toBe(Date.parse(answer(key).checked_at));
    expect(health.durationMs).toBe(answer(key).duration_ms);
  });

  it('a command that is only looked up was not tested, and nobody guesses its tools', async () => {
    host.servers = [command('notes', 'Notes', '/opt/tools/search-mcp --stdio', { env_keys: ['PROBE_ALLOWED'] })];
    const seen = await known('notes');
    expect(seen.current.entry).toMatchObject({ health: { state: 'unchecked' }, tools: null, mounted: false });
    await act(() => checkConnector('notes'));
    expect(seen.current.entry).toMatchObject({ health: { state: 'found' }, tools: null, launch: { command: '/opt/tools/search-mcp', env: ['PROBE_ALLOWED'] } });
    await act(() => testConnector('notes'));
    expect(seen.current.entry.health.state).toBe('alive');
    expect(seen.current.entry.tools).toEqual(HOST_ANSWERS.test_command!.tools);
    expect(seen.current.probe.tested).toEqual({ ok: true, tools: 2 });
    expect(asked(host, 'POST')).toEqual(['POST /api/connectors/notes/health', 'POST /api/connectors/notes/test']);
  });

  it('what was found out about it is gone when its settings change', async () => {
    host.servers = [server('docs', 'Docs')];
    const seen = await known('docs');
    await act(() => testConnector('docs'));
    expect(seen.current.entry).toMatchObject({ health: { state: 'alive' }, mounted: true });
    expect(seen.current.entry.tools).not.toBeNull();
    await act(() => updateMcpServer('docs', { name: 'Docs', mcp: { transport: 'streamable-http', url: 'https://other.example.test/mcp', envKeys: [] } }));
    expect(seen.current.entry).toMatchObject({ health: { state: 'unchecked' }, tools: null });
    // Its name says nothing about whether it works.
    await act(() => checkConnector('docs'));
    await act(() => updateMcpServer('docs', { name: 'Papers', mcp: seen.current.entry.mcp! }));
    expect(seen.current.entry).toMatchObject({ name: 'Papers', health: { state: 'alive' } });
  });

  it('an answer about settings from before says nothing', async () => {
    host.servers = [server('docs', 'Docs')];
    const seen = await known('docs');
    await act(async () => {
      const asking = checkConnector('docs');
      await updateMcpServer('docs', { name: 'Docs', mcp: { transport: 'streamable-http', url: 'https://other.example.test/mcp', envKeys: [] } });
      await asking;
    });
    expect(seen.current.entry.health.state).toBe('unchecked');
    expect(seen.current.probe.running).toBeNull();
  });

  it('a Host that can’t be asked leaves what was known, and says so', async () => {
    host.servers = [server('docs', 'Docs')];
    const seen = await known('docs');
    await act(() => checkConnector('docs'));
    host.fail.set('POST /api/connectors/docs/health', { status: 500, body: { error: 'try later' } });
    await act(() => checkConnector('docs'));
    expect(seen.current.probe).toMatchObject({ running: null, failed: 'try later' });
    expect(seen.current.entry.health.state).toBe('alive');
  });

  it('remembers when it last answered', async () => {
    const before = readHealth(answer('health_http'));
    expect(readHealth(answer('health_http_refused'), before).lastAliveAt).toBe(before.checkedAt);
    expect(readHealth(answer('health_http_refused')).lastAliveAt).toBeNull();
  });
});

describe('Gian’s own', () => {
  it('nothing is claimed before the Host answered', () => {
    const [builtin, browser, computer] = buildConnectors([], []);
    for (const entry of [builtin!, browser!, computer!]) expect(entry).toMatchObject({ health: { state: 'unchecked' }, tools: null });
  });

  it('Browser Use has its driver’s tools, and its switch is the Host’s', async () => {
    const { result } = renderHook(() => ({ status: useBrowserUseStatus(), entry: useConnectors(NONE)[1]! }));
    await waitFor(() => expect(result.current.status?.driver).toBe('agent-browser'));
    expect(result.current.entry).toMatchObject({ id: 'browser-use', enabled: true, health: { state: 'alive' }, tools: [{ name: 'browser.open' }, { name: 'browser.click' }, { name: 'browser.fill' }] });
    await act(() => setBrowserUseEnabled(false));
    expect(host.browserUse.enabled).toBe(false);
    expect(result.current.entry).toMatchObject({ enabled: false, health: { state: 'disabled' } });
  });
});

describe('servers a bot goes without', () => {
  const ada = (mcpOptOuts: string[]) => ({ id: 'ada', mcpOptOuts }) as BotView;

  it('come from the bot, for each bot by itself', () => {
    renderHook(() => { useBotMcpOptOuts([ada(['docs']), { id: 'ben', mcpOptOuts: ['mail'] } as BotView]); });
    // A bot's settings know only that bot.
    renderHook(() => { useBotMcpOptOuts([ada(['docs'])]); });
    expect([isMcpOn('docs', 'ada'), isMcpOn('mail', 'ada'), isMcpOn('mail', 'ben')]).toEqual([false, true, false]);
  });

  it('two switched at once are both saved, with Browser Use that was off', async () => {
    renderHook(() => { useBotMcpOptOuts([ada(['browser-use'])]); });
    await act(() => Promise.all([setMcpOn('docs', 'ada', false), setMcpOn('mail', 'ada', false)]));
    expect(host.optOuts.ada).toEqual(['browser-use', 'docs', 'mail']);
  });

  it('one that can’t be saved goes back alone', async () => {
    renderHook(() => { useBotMcpOptOuts([ada([])]); });
    await act(() => setMcpOn('mail', 'ada', false));
    host.fail.set('PUT /api/pa/bots/ada/mcp-opt-outs', { status: 500, body: { error: 'disk full' } });
    await act(() => expect(setMcpOn('docs', 'ada', false)).rejects.toThrow('disk full'));
    expect([isMcpOn('docs', 'ada'), isMcpOn('mail', 'ada')]).toEqual([true, false]);
  });
});

it('the answer to the last question counts', async () => {
  host.servers = [server('docs', 'Docs')];
  const { result } = renderHook(() => useMcpRegistry());
  await waitFor(() => expect(result.current.records).toHaveLength(1));
  const slow = refreshRegistry();
  host.servers = [server('docs', 'Docs'), server('mail', 'Mail')];
  await act(async () => { await refreshRegistry(); await slow; });
  expect(result.current.records).toHaveLength(2);
});

describe('a new token', () => {
  it.each(['created', 'rotated'] as const)('%s: comes with the commands, which stand beside the binding', async key => {
    const real = HOST_ANSWERS[key]!;
    const bound = host.bind('ada', 'Builds');
    host.requests.length = 0;
    const path = `/api/pa/bots/ada/connectors${key === 'created' ? '' : `/${bound.id}/rotate`}`;
    // The Host of these tests answers in the shape the real one does…
    const made = host.respond(path, { method: 'POST', body: JSON.stringify({ name: 'Other', wake: true, icon: 'bell' }) })!.body as Record<string, object>;
    const shape = (answer: Record<string, unknown>) => Object.keys(answer).sort();
    expect(shape(made)).toEqual(shape(real));
    expect(shape({ icon: 1, ...made.binding })).toEqual(shape(real.binding as Record<string, unknown>));
    // …and what that one said is what the page shows.
    host.fail.set(`POST ${path}`, { status: key === 'created' ? 201 : 200, body: real });
    const { binding, token } = key === 'created' ? await createBotConnector('ada', { name: 'Builds', wake: true }) : await rotateBotConnector('ada', bound.id);
    expect(token).toBe('pa1_made-up');
    expect(snippet(binding, 'script')).toContain("| '/data/gian test/bots/bot-1/connectors/id/send'");
    expect(snippet(binding, 'curl')).toContain("--unix-socket '/data/gian test/run/gian-tool-v1.sock'");
  });
});
