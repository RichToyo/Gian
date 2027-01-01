/** MCP servers at an address with headers, public and secret (`mcpHttpHeaders`,
 *  #258), and what an older Host is asked and told. */
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EnvDraftRow } from '../src/agents/launch-model.js';
import { __resetAgentPermissionsForTests } from '../src/connectors8/agent-permissions.js';
import { __resetConnectorsAdapterForTests } from '../src/connectors8/connectors-adapter.js';
import { filled, headerIssues, managedRows, readHeaders } from '../src/connectors8/headers.js';
import { __resetInboundForTests } from '../src/connectors8/inbound.js';
import { __resetFeedback, getSnapshot } from '../src/feedback.js';
import { command, connectorsHost, openPage, server } from './connectors-page-utils.js';
import { HOST_ANSWERS, type ConnectorsHost } from './fixtures/connectors-host.js';

const SECRET = 'Bearer made-up-value-1234';
const dialog = () => within(screen.getByRole('dialog'));
const press = (name: string | RegExp) => dialog().getByRole('button', { name });
const box = (name: string | RegExp) => dialog().getByRole('textbox', { name });
const rows = () => dialog().queryAllByTestId('agent-env-row');
const row = (key: string) => within(rows().find(entry => entry.dataset.key === key)!);
const said = () => dialog().getAllByTestId('agent-env-error').map(node => node.textContent);
const last = (host: ConnectorsHost, method: string) => host.requests.filter(request => request.method === method && !request.path.endsWith('/health')).at(-1)!.body as Record<string, unknown>;
const secretBox = (key: string) => dialog().getByRole('checkbox', { name: `Secret: ${key}` });
type Page = Awaited<ReturnType<typeof openPage>>;

let host: ConnectorsHost;
beforeEach(() => {
  localStorage.clear();
  __resetFeedback();
  __resetConnectorsAdapterForTests();
  __resetInboundForTests();
  __resetAgentPermissionsForTests();
  host = connectorsHost();
  host.gateway = true;
  host.headers = true;
  host.agents = [{ id: 'cc', name: 'Claude Code' }, { id: 'cx', name: 'Codex' }];
});
afterEach(cleanup);

/** "+ Add" at the address of a server named Board. */
async function toAddress(): Promise<Page> {
  const page = await openPage(host);
  await page.user.click(screen.getByTestId('conn8-add-button'));
  await page.user.click(dialog().getByRole('checkbox', { name: /MCP server/ }));
  await page.user.click(dialog().getByRole('checkbox', { name: /Pushes events/ }));
  await page.user.type(box('Name'), 'Board');
  await page.user.click(press('Next'));
  await page.user.type(box('Address'), 'https://board.example.test/mcp');
  return page;
}

async function header({ user }: Page, name: string, value = '') {
  await user.click(press('Add header'));
  await user.type(within(rows().at(-1)!).getByRole('textbox', { name: 'Header name' }), name);
  if (value) await user.type(within(rows().at(-1)!).getByLabelText(`Value of ${name}`), value);
}

async function edit(more: Parameters<typeof server>[2] = {}): Promise<Page> {
  host.servers = [server('board', 'Board', { headers: { 'X-Region': 'west' }, secret_header_keys: ['Authorization', 'X-Api-Key'], ...more })];
  host.keychain.set('board header:Authorization', 'first-made-up').set('board header:X-Api-Key', 'second-made-up');
  const page = await openPage(host);
  await page.pick('board');
  await page.menu('Edit…');
  return page;
}
const closed = () => waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

describe('Add', () => {
  it('sends public and secret headers once, and keeps no secret', async () => {
    const logged = [vi.spyOn(console, 'log'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'error')];
    const page = await toAddress();
    const startRun = vi.spyOn(page.operations.store, 'startRun');
    await header(page, 'X-Region', 'west');
    await header(page, 'Authorization', ` ${SECRET} `);
    expect(row('Authorization').getByTestId('agent-env-secret-input')).toHaveAttribute('type', 'password');
    expect(row('Authorization').getByTestId('agent-env-secret-input')).toHaveAttribute('placeholder', 'Bearer …');
    expect(document.body.innerHTML).not.toContain('made-up-value');

    await page.user.click(press('Add'));
    await dialog().findByRole('heading', { name: 'Board is ready' });
    expect(last(host, 'POST')).toMatchObject({
      transport: 'streamable-http', url: 'https://board.example.test/mcp', headers: { 'X-Region': 'west' }, secret_header_keys: ['Authorization'], secret_headers: { Authorization: SECRET },
      cwd: '', env: {}, secret_env_keys: [],
    });
    expect(last(host, 'POST')).not.toHaveProperty('secret_env');
    await page.user.click(press('Done'));
    expect((await screen.findByTestId('conn8-config-headers')).textContent).toBe('HeadersX-Region: west · Authorization (secret)');
    const elsewhere = [document.body.innerHTML, JSON.stringify({ ...localStorage, ...sessionStorage }), JSON.stringify(startRun.mock.calls), JSON.stringify(logged.map(spy => spy.mock.calls)),
      location.href, document.title, JSON.stringify(host.requests.filter(({ method, path }) => `${method} ${path}` !== 'POST /api/connectors'))];
    for (const text of elsewhere) expect(text).not.toContain('made-up-value');
    for (const spy of logged) spy.mockRestore();
  });

  it('a name that sounds like a credential is secret and can’t be made public', async () => {
    const page = await toAddress();
    for (const name of ['Authorization', 'X-API_Key', 'Cookie', 'X-Refresh-Tokens', 'x-password', 'X-Client-Secret', 'My-Credentials']) {
      await header(page, name);
      expect([name, (secretBox(name) as HTMLInputElement).checked, (secretBox(name) as HTMLInputElement).disabled]).toEqual([name, true, true]);
    }
    // Others only start as one.
    await header(page, 'X-Session', 'made-up');
    expect(secretBox('X-Session')).toBeChecked();
    await page.user.click(secretBox('X-Session'));
    expect(row('X-Session').getByTestId('agent-env-value')).toHaveValue('made-up');
    // A public one that gets such a name becomes secret, also after a click on the box.
    await page.user.type(row('X-Session').getByRole('textbox', { name: 'Header name' }), '-Token');
    expect(secretBox('X-Session-Token')).toBeChecked();
    expect(secretBox('X-Session-Token')).toBeDisabled();
    await header(page, 'X-Region');
    expect(secretBox('X-Region')).not.toBeChecked();
    expect(secretBox('X-Region')).toBeEnabled();
  });

  it('a covered value stays covered while its name changes', async () => {
    const page = await toAddress();
    await header(page, 'Authorization', SECRET);
    await page.user.type(row('Authorization').getByRole('textbox', { name: 'Header name' }), `{Backspace>${'uthorization'.length}/}-Team`);
    expect(secretBox('A-Team')).toBeChecked();
    expect(secretBox('A-Team')).toBeEnabled();
    expect(document.body.innerHTML).not.toContain('made-up-value');
  });

  it('a server that didn’t get a sign-in: the last step says which header is missing', async () => {
    const page = await toAddress();
    const respond = host.respond.bind(host);
    host.respond = (url, init) => (/\/health$/.test(url) ? { status: 200, body: HOST_ANSWERS.health_http_sign_in! } : respond(url, init));
    await page.user.click(press('Add'));
    await waitFor(() => expect(dialog().getByTestId('conn8-add-server')).toHaveTextContent('It wants a sign-in (HTTP 401). Add the header it asks for under Edit, often Authorization.'));
  });

  it('a header is something typed: closing asks before it is lost', async () => {
    host.bind('ada', 'Build bot');
    const page = await openPage(host);
    await screen.findByRole('heading', { name: 'Build bot' });
    await page.menu('Add an MCP server…');
    await header(page, 'X-Region');
    await page.user.keyboard('{Escape}');
    expect(await screen.findByText('Discard what you typed?')).toBeVisible();
    await page.user.click(screen.getByRole('button', { name: 'Discard' }));
    await closed();
  });

  it('says at once why a name isn’t the owner’s to set, and doesn’t go on with it', async () => {
    const page = await toAddress();
    await header(page, 'content-type', 'text/plain');
    expect(said()).toEqual(['content-type is set by the connection itself. Remove this row.']);
    expect(row('content-type').getByRole('textbox', { name: 'Header name' })).not.toHaveAttribute('aria-invalid');
    await page.user.click(press('Add'));
    expect(said()).toEqual(['content-type is set by the connection itself. Remove this row.']);
    expect(row('content-type').getByRole('textbox', { name: 'Header name' })).toHaveFocus();
    await page.user.clear(row('content-type').getByRole('textbox', { name: 'Header name' }));
    await page.user.type(rows()[0]!.querySelector('input')!, 'Accept-Language');
    expect(dialog().queryByTestId('agent-env-error')).toBeNull();
    expect(host.servers).toEqual([]);
  });

  it('says at the row what is wrong, before anything is sent', async () => {
    const page = await toAddress();
    await header(page, 'X Team', 'north');
    await header(page, 'X-Region', 'west');
    await header(page, 'x-region', 'east');
    await header(page, 'Authorization');
    await header(page, 'X-Note', 'caf\u00e9 \u201cx\u201d');
    await page.user.click(press('Add header'));
    await page.user.type(within(rows().at(-1)!).getByLabelText('Value of Header name'), 'alone');
    await page.user.click(press('Add'));
    expect(said()).toEqual([
      'X Team can’t be the name of a header. Use letters, digits and hyphens.', 'x-region is set above already.', 'Type a value.',
      'This value has a character that can’t be sent in a header.', 'Give this header a name.',
    ]);
    expect(row('X Team').getByRole('textbox', { name: 'Header name' })).toHaveFocus();
    expect(host.requests.some(({ method }) => method === 'POST')).toBe(false);
  });

  it('an empty row isn’t a header', async () => {
    const page = await toAddress();
    await page.user.click(press('Add header'));
    await page.user.click(press('Add'));
    await dialog().findByRole('heading', { name: 'Board is ready' });
    expect(last(host, 'POST')).toMatchObject({ headers: {}, secret_header_keys: [] });
  });

  it('the Keychain that doesn’t take a secret: nothing is added, and what was typed stays', async () => {
    const page = await toAddress();
    await header(page, 'Authorization', SECRET);
    host.fail.set('POST /api/connectors', { status: 500, body: { error: 'connector secret unavailable' } });
    await page.user.click(press('Add'));
    expect(await dialog().findByTestId('conn8-add-error')).toHaveTextContent('The macOS Keychain didn’t take the secret.');
    expect(host.servers).toEqual([]);
    expect(dialog().getByTestId<HTMLInputElement>('agent-env-secret-input').value).toBe(SECRET);
    expect(document.body.textContent).not.toMatch(/made-up-value|is ready|is added/);
    await page.user.click(press('Add'));
    await dialog().findByRole('heading', { name: 'Board is ready' });
    expect([...host.keychain.values()]).toEqual([SECRET]);
  });

  it('a secret that also stands where everybody can read it', async () => {
    const page = await toAddress();
    await header(page, 'Authorization', 'board');
    await page.user.click(press('Add'));
    expect(await dialog().findByTestId('conn8-add-error')).toHaveTextContent('A secret value also stands in the name, the description, the address or another header');
    expect(within(dialog().getByTestId('conn8-add-headers')).getByTestId('conn8-add-error')).toBeVisible();
    expect(host.servers).toEqual([]);
  });

  it('a Host that no longer takes headers gets no secret', async () => {
    const page = await toAddress();
    await header(page, 'Authorization', SECRET);
    host.headers = false;
    await page.user.click(press('Add'));
    expect(await dialog().findByTestId('conn8-add-error')).toHaveTextContent('Gian didn’t confirm that it can use headers, so nothing was sent.');
    expect(host.requests.some(({ method }) => method === 'POST')).toBe(false);
    expect(host.servers).toEqual([]);
  });

  it('a command has no headers, and those typed before aren’t sent with it', async () => {
    const page = await toAddress();
    await header(page, 'Authorization', SECRET);
    await page.user.click(dialog().getByRole('radio', { name: 'Command' }));
    expect(dialog().queryByRole('button', { name: 'Add header' })).toBeNull();
    await page.user.type(box('Command'), 'search-mcp');
    await page.user.click(press('Add'));
    await dialog().findByRole('heading', { name: 'Board is ready' });
    expect(last(host, 'POST')).toMatchObject({ transport: 'stdio', headers: {}, secret_header_keys: [] });
    expect(last(host, 'POST')).not.toHaveProperty('secret_headers');
  });

  it('a dialog that was closed forgets the secret', async () => {
    const page = await toAddress();
    await header(page, 'Authorization', SECRET);
    await page.user.click(press('Back'));
    await page.user.click(press('Next'));
    expect(dialog().getByTestId<HTMLInputElement>('agent-env-secret-input').value).toBe(SECRET);
    await page.user.click(press('Back'));
    await page.user.click(press('Cancel'));
    const discard = screen.queryByRole('button', { name: /Discard/ });
    if (discard) await page.user.click(discard);
    await closed();
    await page.user.click(screen.getByTestId('conn8-add-button'));
    await page.user.click(dialog().getByRole('checkbox', { name: /MCP server/ }));
    await page.user.type(box('Name'), 'Board');
    await page.user.click(press('Next'));
    expect(rows()).toEqual([]);
  });
});

describe('Edit', () => {
  it('leaves headers alone that nobody touched, also what another window made of them', async () => {
    const { user } = await edit();
    expect(rows().map(entry => entry.dataset.key)).toEqual(['Authorization', 'X-Api-Key', 'X-Region']);
    expect(row('Authorization').getByTestId('agent-env-masked')).toBeVisible();
    host.servers[0]!.headers = { 'X-Region': 'east' };
    await user.type(box(/Description/), 'Cards');
    await user.click(press('Save'));
    await closed();
    for (const field of ['headers', 'secret_header_keys', 'secret_headers']) expect(last(host, 'PATCH')).not.toHaveProperty(field);
    expect(host.servers[0]).toMatchObject({ description: 'Cards', headers: { 'X-Region': 'east' }, secret_header_keys: ['Authorization', 'X-Api-Key'] });
    expect((await screen.findByTestId('conn8-config-headers')).textContent).toContain('X-Region: east');
  });

  it('replaces one secret, removes another, and changes a public one', async () => {
    const { user } = await edit();
    await user.click(row('Authorization').getByRole('button', { name: 'Replace…' }));
    await user.type(row('Authorization').getByLabelText('Value of Authorization'), SECRET);
    await user.click(row('X-Api-Key').getByRole('button', { name: 'Remove X-Api-Key' }));
    await user.type(row('X-Region').getByRole('textbox', { name: 'Value of X-Region' }), '-2');
    await user.click(press('Save'));
    await closed();
    expect(last(host, 'PATCH')).toMatchObject({ headers: { 'X-Region': 'west-2' }, secret_header_keys: ['Authorization'], secret_headers: { Authorization: SECRET } });
    expect([...host.keychain]).toEqual([['board header:Authorization', SECRET]]);
  });

  it('a public change keeps the secrets by name, without a value or a mask', async () => {
    const { user } = await edit();
    await user.click(row('X-Region').getByRole('button', { name: 'Remove X-Region' }));
    await user.click(press('Save'));
    await closed();
    expect(last(host, 'PATCH')).toMatchObject({ headers: {}, secret_header_keys: ['Authorization', 'X-Api-Key'] });
    expect(last(host, 'PATCH')).not.toHaveProperty('secret_headers');
    expect(JSON.stringify(last(host, 'PATCH'))).not.toContain('•');
    expect([...host.keychain.values()]).toEqual(['first-made-up', 'second-made-up']);
  });

  it('without its last secret, an empty list goes to the Host', async () => {
    const { user } = await edit();
    for (const name of ['Authorization', 'X-Api-Key']) await user.click(row(name).getByRole('button', { name: `Remove ${name}` }));
    await user.click(press('Save'));
    await closed();
    expect(last(host, 'PATCH').secret_header_keys).toEqual([]);
    expect(host.keychain.size).toBe(0);
  });

  it('a secret that becomes public needs its value again', async () => {
    const { user } = await edit({ headers: {}, secret_header_keys: ['X-Session'] });
    host.keychain.clear();
    host.keychain.set('board header:X-Session', 'third-made-up');
    await user.click(secretBox('X-Session'));
    await user.click(press('Save'));
    expect(said()).toEqual(['Type the value again: a secret one isn’t shown any more.']);
    await user.type(row('X-Session').getByRole('textbox', { name: 'Value of X-Session' }), 'blue');
    await user.click(press('Save'));
    await closed();
    expect(last(host, 'PATCH')).toMatchObject({ headers: { 'X-Session': 'blue' }, secret_header_keys: [] });
  });

  it('to a command and back: a command loses the headers, an SSE address stays one', async () => {
    const { user } = await edit({ transport: 'sse', url: 'https://board.example.test/sse' });
    await user.click(dialog().getByRole('radio', { name: 'Command' }));
    await user.click(dialog().getByRole('radio', { name: 'Address' }));
    await user.type(box(/Description/), 'x');
    await user.click(press('Save'));
    await closed();
    expect(last(host, 'PATCH')).toMatchObject({ transport: 'sse' });
    expect(last(host, 'PATCH')).not.toHaveProperty('headers');
    await user.click(screen.getByTestId('conn8-title-menu'));
    await user.click(await screen.findByRole('menuitem', { name: 'Edit…' }));
    await user.click(dialog().getByRole('radio', { name: 'Command' }));
    await user.type(box('Command'), 'search-mcp');
    await user.click(press('Save'));
    await closed();
    expect(last(host, 'PATCH')).toMatchObject({ transport: 'stdio', url: '', headers: {}, secret_header_keys: [] });
    expect(host.servers[0]).toMatchObject({ transport: 'stdio', command: 'search-mcp' });
    expect(host.keychain.size).toBe(0);
  });

  it('a command that becomes an address takes headers with it', async () => {
    host.servers = [command('notes', 'Notes', 'search-mcp')];
    const page = await openPage(host);
    await page.pick('notes');
    await page.menu('Edit…');
    await page.user.click(dialog().getByRole('radio', { name: 'Address' }));
    await page.user.type(box('Address'), 'https://notes.example.test/mcp');
    await header(page, 'Authorization', SECRET);
    await page.user.click(press('Save'));
    await closed();
    expect(last(host, 'PATCH')).toMatchObject({ transport: 'streamable-http', command: '', secret_header_keys: ['Authorization'], secret_headers: { Authorization: SECRET } });
  });

  it('the Keychain that fails: read again, what was typed stays, and nothing says saved', async () => {
    const { user } = await edit();
    await user.click(row('Authorization').getByRole('button', { name: 'Replace…' }));
    await user.type(row('Authorization').getByLabelText('Value of Authorization'), SECRET);
    host.fail.set('PATCH /api/connectors/board', { status: 500, body: { error: 'connector secret unavailable' } });
    const before = host.requests.length;
    await user.click(press('Save'));
    expect(await dialog().findByTestId('conn8-edit-error')).toHaveTextContent('Nothing was changed: The macOS Keychain didn’t take the secret.');
    expect(host.requests.slice(before).map(({ method, path }) => `${method} ${path}`)).toContain('GET /api/connectors');
    expect(dialog().getByTestId<HTMLInputElement>('agent-env-secret-input').value).toBe(SECRET);
    // The one "saved" on the page is the way back to the stored secret.
    expect(row('Authorization').getByRole('button', { name: 'Keep saved value' })).toBeVisible();
    expect(document.body.textContent!.replace('Keep saved value', '')).not.toMatch(/saved|made-up-value/i);
    await user.click(press('Save'));
    await closed();
    expect(host.keychain.get('board header:Authorization')).toBe(SECRET);
  });

  it('a switch that fails for the Keychain says what helps, and stays as it was', async () => {
    host.servers = [server('board', 'Board', { secret_header_keys: ['Authorization'] })];
    host.fail.set('PATCH /api/connectors/board', { status: 500, body: { error: 'connector secret unavailable' } });
    const page = await openPage(host);
    await page.pick('board');
    await page.menu('Disable');
    await waitFor(() => expect(getSnapshot().toasts.map(({ title, message }) => `${title}: ${message}`)).toEqual([
      'Couldn’t change the connector: The macOS Keychain didn’t give Gian its secret. Unlock it, or enter the secret again under Edit.',
    ]));
    expect(screen.getByTestId('conn8-status')).toHaveTextContent('Enabled');
  });

  it('an old secret that the Keychain keeps: not finished, and the bots keep the new name', async () => {
    host.bind('ada', 'Board');
    const { user } = await edit();
    await user.type(box('Name'), ' 2');
    const respond = host.respond.bind(host);
    let once = true;
    host.respond = (url, init) => {
      const answer = respond(url, init);
      if (!once || init?.method !== 'PATCH' || !url.endsWith('/api/connectors/board')) return answer;
      once = false;
      return { status: 500, body: { error: 'connector secret cleanup failed' } };
    };
    await user.click(press('Save'));
    expect((await dialog().findByTestId('conn8-edit-error')).textContent).toMatch(/^This isn’t finished: the macOS Keychain didn’t let go of the old secret\./);
    expect(host.bindings.map(({ name }) => name)).toEqual(['Board 2']);
    expect(host.servers[0]!.name).toBe('Board 2');
  });

  it('a Host that no longer takes headers: nothing is sent', async () => {
    const { user } = await edit();
    await user.type(row('X-Region').getByRole('textbox', { name: 'Value of X-Region' }), '-2');
    host.headers = false;
    await user.click(press('Save'));
    expect(await dialog().findByTestId('conn8-add-error')).toHaveTextContent('Gian didn’t confirm that it can use headers, so nothing was sent.');
    expect(host.requests.some(({ method }) => method === 'PATCH')).toBe(false);
    expect(host.servers[0]!.headers).toEqual({ 'X-Region': 'west' });
  });

  it('a secret that is gone at the Host has to be typed again', async () => {
    const { user } = await edit();
    host.servers[0]!.secret_header_keys = ['X-Api-Key'];
    host.keychain.delete('board header:Authorization');
    await user.type(row('X-Region').getByRole('textbox', { name: 'Value of X-Region' }), '-2');
    await user.click(press('Save'));
    expect(await dialog().findByTestId('conn8-add-error')).toHaveTextContent('Gian didn’t take the address with these headers. Check them.');
    expect(row('Authorization').queryByTestId('agent-env-masked')).toBeNull();
    expect(row('X-Api-Key').getByTestId('agent-env-masked')).toBeVisible();
    expect(row('X-Region').getByRole('textbox', { name: 'Value of X-Region' })).toHaveValue('west-2');
    await user.click(press('Save'));
    expect(said()).toEqual(['Type a value.']);
    await user.type(row('Authorization').getByLabelText('Value of Authorization'), SECRET);
    await user.click(press('Save'));
    await closed();
    expect(host.keychain.get('board header:Authorization')).toBe(SECRET);
  });
});

describe('which agents get it', () => {
  it('an SSE server: headers and a test, but no agent gets it without a word of the Host', async () => {
    host.servers = [server('feed', 'Feed', { transport: 'sse', headers: { 'X-Region': 'west' } })];
    host.tests.feed = { ...HOST_ANSWERS.test_command!, tools: [{ name: 'one' }] };
    const page = await openPage(host);
    await page.pick('feed');
    expect(screen.getByTestId('conn8-status')).toHaveTextContent('Not used by agents yet');
    expect(screen.getByTestId('conn8-coverage-left')).toBeVisible();
    await page.user.click(screen.getByTestId('conn8-test'));
    await waitFor(() => expect(screen.getByTestId('conn8-note').textContent).toBe('It works: 1 tool. Agents can’t use this older kind of address (SSE) yet.'));
    // The Host lists it for each agent all the same.
    await page.part('agents');
    expect(screen.getByTestId('conn8-mcp-coverage').textContent).toBe('AgentsAgents can’t use this older kind of address (SSE) yet, so none gets its tools.');
    await page.user.click(screen.getByTestId('conn8-row-agents'));
    expect(screen.queryByRole('switch', { name: /^Feed/ })).toBeNull();
    expect(screen.getByTestId('conn8-perm-always').textContent).toBe('For every agent, without a switch: Gian Built-in MCP.');
    await page.pick('feed');
    await page.menu('Edit…');
    expect(rows().map(entry => entry.dataset.key)).toEqual(['X-Region']);
  });

  it('with the Host’s word for it an SSE server is one like the others, also in the list of the agents', async () => {
    host.sse = true;
    host.servers = [server('feed', 'Feed', { transport: 'sse' }), server('off', 'Archive', { enabled: false }), command('notes', 'Notes', 'search-mcp')];
    host.tests.feed = { ...HOST_ANSWERS.test_command!, tools: [{ name: 'one' }] };
    const page = await openPage(host);
    await page.pick('feed');
    expect(screen.getByTestId('conn8-status')).toHaveTextContent('Enabled');
    expect(screen.queryByTestId('conn8-coverage-left')).toBeNull();
    await page.user.click(screen.getByTestId('conn8-test'));
    await waitFor(() => expect(screen.getByTestId('conn8-note').textContent).toBe('It works: 1 tool.'));
    await page.part('agents');
    expect(screen.getByTestId('conn8-agents-line').textContent).toBe('A switch counts for all bots and sessions of that agent. A session that is running keeps what it has until it starts again.');
    await page.user.click(screen.getByRole('switch', { name: 'Feed · Codex' }));
    await waitFor(() => expect(host.agentsWithout.feed).toEqual(['cx']));
    // One that is off for everybody keeps its switches.
    await page.pick('off');
    await page.part('agents');
    expect(screen.getByTestId('conn8-agents-line').textContent).toBe('Off for everyone: no agent has it now. The switches stay as you set them.');
    expect(screen.getByRole('switch', { name: 'Archive · Codex' })).toBeVisible();
    // A command is asked for with each use: nothing to say about sessions.
    await page.pick('notes');
    await page.part('agents');
    expect(screen.getByTestId('conn8-agents-line').textContent).toBe('A switch counts for all bots and sessions of that agent.');
    await page.user.click(screen.getByTestId('conn8-row-agents'));
    expect(screen.getByTestId('conn8-perm-next').textContent).toBe('With a server at an address, a session that is running keeps what it has until it starts again.');
    expect(screen.getByTestId('conn8-perm-always').textContent).toBe('For every agent, without a switch: Gian Built-in MCP.');
    expect(screen.getAllByRole('switch', { name: /· Codex$/ })).toHaveLength(5);
  });

  it('a server that wants a sign-in: which header, or that it is wrong', async () => {
    host.servers = [server('docs', 'Docs'), server('board', 'Board', { secret_header_keys: ['Authorization'] })];
    host.checks.docs = host.checks.board = HOST_ANSWERS.health_http_sign_in!;
    const page = await openPage(host);
    await page.pick('docs');
    await waitFor(() => expect(screen.getByTestId('conn8-note').textContent).toBe('It wants a sign-in (HTTP 401). Add the header it asks for under Edit, often Authorization.'));
    await page.pick('board');
    await waitFor(() => expect(screen.getByTestId('conn8-note').textContent).toBe('It didn’t take the sign-in (HTTP 401). Check the headers under Edit.'));
  });

  it('one that was stored as “http” reads as an address', async () => {
    host.servers = [server('docs', 'Docs', { transport: 'http' as 'sse' })];
    await openPage(host);
    expect(await screen.findByTestId('conn8-config')).toHaveTextContent('KindAddress (HTTP)');
    expect(screen.getByTestId('conn8-status')).toHaveTextContent('Enabled');
  });
});

describe('with a Host from before', () => {
  beforeEach(() => { host.headers = false; });

  it('nobody is asked for a header, and none is sent', async () => {
    const page = await toAddress();
    expect(dialog().queryByRole('button', { name: 'Add header' })).toBeNull();
    expect(document.body.textContent).not.toMatch(/[Hh]eader/);
    const respond = vi.spyOn(host, 'respond');
    await page.user.click(press('Add'));
    await dialog().findByRole('heading', { name: 'Board is ready' });
    expect(Object.keys(last(host, 'POST')).sort()).toEqual(['args', 'command', 'cwd', 'description', 'env', 'env_keys', 'icon', 'name', 'secret_env_keys', 'transport', 'url']);
    // The Host is asked what it can do when a page opens, not again before a save without headers.
    const asked = respond.mock.calls.map(([url, init]) => `${init?.method ?? 'GET'} ${url}`);
    expect(asked).toContain('POST /api/connectors');
    expect(asked.slice(0, asked.indexOf('POST /api/connectors'))).toEqual([]);
  });

  it('SSE reaches no agent, a sign-in has no way, and an address has no switch', async () => {
    host.servers = [server('feed', 'Feed', { transport: 'sse', enabled: false }), server('docs', 'Docs')];
    host.checks.docs = HOST_ANSWERS.health_http_sign_in!;
    const page = await openPage(host);
    await page.pick('feed');
    await page.part('agents');
    expect(screen.getByTestId('conn8-agents-line').textContent).toBe('Agents can’t use this older kind of address (SSE) yet, so none gets its tools.');
    await page.pick('docs');
    await waitFor(() => expect(screen.getByTestId('conn8-note').textContent).toBe('It wants a sign-in (HTTP 401). Gian sends none.'));
    await page.user.click(screen.getByTestId('conn8-row-agents'));
    expect(screen.queryByTestId('conn8-perm-next')).toBeNull();
    expect(screen.getByTestId('conn8-perm-always').textContent).toContain('Docs');
  });
});

describe('headers.ts', () => {
  const made = (key: string, value = 'x', more: Partial<EnvDraftRow> = {}): EnvDraftRow => ({ id: key, key, value, secret: false, stored: false, replace: false, saved: null, ...more });
  const codes = (...all: EnvDraftRow[]) => headerIssues(all).map(issue => issue.code);

  it('refuses what the Host refuses, by its limits', () => {
    for (const name of ['Host', 'Connection', 'Content-Length', 'Transfer-Encoding', 'Upgrade', 'TE', 'Trailer', 'Accept', 'Content-Type', 'MCP-Session-ID', 'MCP-Protocol-Version']) expect([name, ...codes(made(name))]).toEqual([name, 'HEADER_MANAGED']);
    expect(codes(made('a'.repeat(128)))).toEqual([]);
    expect(codes(made('a'.repeat(129)))).toEqual(['HEADER_NAME']);
    for (const name of ['a:b', 'a b', 'a/b', 'é', 'a(b)']) expect(codes(made(name))).toEqual(['HEADER_NAME']);
    expect(codes(made('A!#$%&\'*+.^_`|~0-z'))).toEqual([]);
    expect(codes(made('A', 'é'.repeat(16384)))).toEqual([]);
    expect(codes(made('A', `${'é'.repeat(16384)}x`))).toEqual(['HEADER_LONG']);
    const many = (n: number) => Array.from({ length: n }, (_, i) => made(`X-${i}`));
    expect(codes(...many(128))).toEqual([]);
    expect(codes(...many(129))).toEqual(['HEADER_MANY']);
  });

  it('takes a tab and Latin letters, and nothing that can’t be sent', () => {
    expect(codes(made('A', 'one\ttwo é'))).toEqual([]);
    for (const bad of ['\u0001', '\u007f', '\u0085', '\n', '\u2026', '\u{1f600}']) expect([bad, ...codes(made('A', `a${bad}b`))]).toEqual([bad, 'HEADER_CHARACTER']);
  });

  it('spaces around a name and a value mean nothing, and an empty row is none', () => {
    expect(filled([made(' X-A ', ' 1 '), made(' ', ''), made('', '2')]).map(({ key, value }) => [key, value])).toEqual([['X-A', '1'], ['', '2']]);
    expect(managedRows([made(' Content-Type '), made('X-Type')]).map(({ code, severity, key }) => [code, severity, key])).toEqual([['HEADER_MANAGED', 'warning', 'Content-Type']]);
  });

  it('sends a value only for a secret that is new or replaced', () => {
    expect(readHeaders([made('A', '1'), made('B', '', { secret: true, stored: true }), made('C', '3', { secret: true })])).toEqual({ headers: { A: '1' }, secretHeaders: ['B', 'C'], values: { C: '3' } });
  });
});
