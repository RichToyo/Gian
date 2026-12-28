/** Connectors that are a command: with a Host that runs them for agents
 *  (`stdioMcpGateway`, #188), and with one that doesn't. */
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@gian/shared';
import { __resetConnectorsAdapterForTests } from '../src/connectors8/connectors-adapter.js';
import { __resetInboundForTests } from '../src/connectors8/inbound.js';
import { CODING, command, connectorsHost, openPage, server } from './connectors-page-utils.js';
import type { ConnectorsHost } from './fixtures/connectors-host.js';

const SECRET = 'made-up-value-1234';
const dialog = () => within(screen.getByRole('dialog'));
const press = (name: string | RegExp) => dialog().getByRole('button', { name });
const box = (name: string | RegExp) => dialog().getByRole('textbox', { name });
const rows = () => dialog().queryAllByTestId('agent-env-row');
const last = (host: ConnectorsHost, method: string) => host.requests.filter(request => request.method === method && !request.path.endsWith('/health')).at(-1)!.body as Record<string, unknown>;

let host: ConnectorsHost;
beforeEach(() => {
  __resetConnectorsAdapterForTests();
  __resetInboundForTests();
  host = connectorsHost();
  host.gateway = true;
});
afterEach(() => {
  cleanup();
  delete (window as { gianDesktop?: unknown }).gianDesktop;
});

type Page = Awaited<ReturnType<typeof openPage>>;

/** "+ Add" at the command of a server named Search. */
async function toCommand(): Promise<Page> {
  const page = await openPage(host);
  await page.user.click(screen.getByTestId('conn8-add-button'));
  await page.user.click(dialog().getByRole('checkbox', { name: /MCP server/ }));
  await page.user.click(dialog().getByRole('checkbox', { name: /Pushes events/ }));
  await page.user.type(box('Name'), 'Search');
  await page.user.click(press('Next'));
  await page.user.click(dialog().getByRole('radio', { name: 'Command' }));
  return page;
}

async function variable({ user }: Page, name: string, value: string) {
  await user.click(press('Add variable'));
  await user.type(within(rows().at(-1)!).getByRole('textbox', { name: 'Variable name' }), name);
  const row = within(rows().at(-1)!);
  await user.type(row.getByLabelText(`Value of ${name}`), value);
}

describe('with a Host that runs commands for agents', () => {
  it('a new one has a folder and variables, and its secrets are written once', async () => {
    const page = await toCommand();
    const { user } = page;
    const startRun = vi.spyOn(page.operations.store, 'startRun');
    expect(dialog().queryByText(/can’t use commands/)).toBeNull();
    await user.type(box('Command'), "/opt/tools/search-mcp --folder '/data/my notes'");
    await user.type(box(/Folder/), '/opt/tools');
    await variable(page, 'MODE', 'local');
    await variable(page, 'SEARCH_TOKEN', SECRET);
    await user.type(box('Variables Gian passes on'), 'LANG');
    // The value of a secret is typed into a covered field and isn't in the markup.
    const typed = dialog().getByTestId('agent-env-secret-input');
    expect(typed).toHaveAttribute('type', 'password');
    expect(document.body.innerHTML).not.toContain(SECRET);

    await user.click(press('Add'));
    await dialog().findByRole('heading', { name: 'Search is ready' });
    expect(last(host, 'POST')).toMatchObject({
      name: 'Search', transport: 'stdio', command: '/opt/tools/search-mcp', args: ['--folder', '/data/my notes'], cwd: '/opt/tools',
      env: { MODE: 'local' }, env_keys: ['LANG'], secret_env_keys: ['SEARCH_TOKEN'], secret_env: { SEARCH_TOKEN: SECRET },
    });
    expect(dialog().queryByTestId('conn8-add-not-yet')).toBeNull();
    await user.click(press('Done'));

    // The page has the name of the secret, never its value.
    const settings = await screen.findByTestId('conn8-config');
    expect(settings).toHaveTextContent('Folder/opt/tools');
    expect(settings).toHaveTextContent('MODE=local · SEARCH_TOKEN (secret) · LANG');
    expect(document.body.innerHTML).not.toContain(SECRET);
    expect(JSON.stringify(startRun.mock.calls)).not.toContain(SECRET);
    expect(JSON.stringify({ ...localStorage, ...sessionStorage })).not.toContain(SECRET);
  });

  it('agents get its tools: bots, where it can be switched off, and coding sessions, but no Worker', async () => {
    host.servers = [command('notes', 'Notes', '/opt/tools/search-mcp'), server('old', 'Old', { transport: 'sse' })];
    const worker = { ...CODING, id: 's-worker', name: 'A Worker', type: 'subtask' } as unknown as Session;
    const page = await openPage(host, { sessions: [CODING, worker] });
    await page.pick('notes');
    expect(screen.getByTestId('conn8-status')).toHaveTextContent('Enabled');
    expect(await page.row('notes')).toHaveAccessibleDescription(/^Command found/);
    await page.user.click(screen.getByTestId('conn8-test'));
    await waitFor(() => expect(screen.getByTestId('conn8-note').textContent).toBe('It works: 2 tools.'));
    await page.part('agents');
    const agents = screen.getByTestId('conn8-mcp-coverage');
    expect(screen.getByTestId('conn8-agents-line')).toHaveTextContent('Every bot and coding session gets its tools. The Workers of a bot don’t.');
    expect(agents).toHaveTextContent('Refactor the store');
    expect(agents).not.toHaveTextContent('A Worker');
    await page.user.click(within(agents).getByRole('switch', { name: 'Notes · Ben' }));
    await waitFor(() => expect(host.optOuts.ben).toEqual(['notes']));
    // The one that no agent can take is still counted.
    expect(screen.getByTestId('conn8-coverage-left')).toHaveTextContent('1 more server');
  });

  it('says at the field what is wrong, before anything is sent', async () => {
    const page = await toCommand();
    const { user } = page;
    await user.type(box('Command'), 'tools/search-mcp');
    await user.click(press('Add'));
    expect(dialog().getByTestId('conn8-add-error')).toHaveTextContent('Write the full path, or only the name of a program.');
    await user.clear(box('Command'));
    await user.type(box('Command'), 'search-mcp');
    await user.type(box(/Folder/), 'tools');
    await user.click(press('Add'));
    expect(box(/Folder/)).toHaveFocus();
    expect(dialog().getByTestId('conn8-add-error')).toHaveTextContent('Write the full path of the folder.');
    await user.clear(box(/Folder/));

    // A name that sounds like a secret starts as one; in the open the Host refuses it.
    await variable(page, 'SEARCH_TOKEN', SECRET);
    const secret = dialog().getByRole('checkbox', { name: 'Secret: SEARCH_TOKEN' });
    expect(secret).toBeChecked();
    await user.click(secret);
    await user.click(press('Add'));
    expect(dialog().getByTestId('agent-env-error')).toHaveTextContent('SEARCH_TOKEN sounds like a secret. Tick Secret');
    await user.click(secret);
    await user.type(box('Variables Gian passes on'), 'SEARCH_TOKEN');
    await user.click(press('Add'));
    expect(dialog().getByTestId('conn8-add-error')).toHaveTextContent('SEARCH_TOKEN is set above already.');
    await user.clear(box('Variables Gian passes on'));
    await user.click(press('Add variable'));
    await user.type(within(rows()[1]!).getByRole('textbox', { name: 'Variable name' }), 'API_KEY');
    await user.click(press('Add'));
    expect(dialog().getByTestId('agent-env-error')).toHaveTextContent('Type a value, or turn Secret off.');
    expect(host.servers).toEqual([]);
  });

  it('a folder that isn’t there: the Host says so, and it is said at the folder', async () => {
    const { user } = await toCommand();
    await user.type(box('Command'), 'search-mcp');
    await user.type(box(/Folder/), '/nowhere');
    await user.click(press('Add'));
    expect(await dialog().findByTestId('conn8-add-error')).toHaveTextContent('There is no folder at this path.');
    expect(box(/Folder/)).toHaveAttribute('aria-invalid', 'true');
    expect(dialog().getByTestId('conn8-add-step')).toHaveTextContent('The server');
  });

  it('the Keychain that doesn’t take a secret: nothing is added, and it says why', async () => {
    const page = await toCommand();
    await page.user.type(box('Command'), 'search-mcp');
    await variable(page, 'SEARCH_TOKEN', SECRET);
    host.fail.set('POST /api/connectors', { status: 500, body: { error: 'connector secret unavailable' } });
    await page.user.click(press('Add'));
    expect(await dialog().findByTestId('conn8-add-error')).toHaveTextContent('The macOS Keychain didn’t take the secret.');
    expect(host.servers).toEqual([]);
  });

  it('the desktop app offers its folder chooser', async () => {
    (window as unknown as { gianDesktop: unknown }).gianDesktop = { files: { pick: vi.fn(async () => ({ paths: [{ kind: 'folder', path: '/opt/tools' }] })) } };
    const { user } = await toCommand();
    await user.click(press('Choose…'));
    await waitFor(() => expect(box(/Folder/)).toHaveValue('/opt/tools'));
  });

  describe('Edit', () => {
    async function edit(): Promise<Page> {
      host.servers = [command('notes', 'Notes', '/opt/tools/search-mcp --stdio', {
        cwd: '/opt/tools', env: { MODE: 'local' }, env_keys: ['LANG'], secret_env_keys: ['OLD_TOKEN', 'SEARCH_TOKEN'],
      })];
      host.keychain.set('notes OLD_TOKEN', 'old').set('notes SEARCH_TOKEN', 'first');
      const page = await openPage(host);
      await page.pick('notes');
      await page.menu('Edit…');
      return page;
    }
    const row = (key: string) => within(rows().find(entry => entry.dataset.key === key)!);

    it('keeps the secrets nobody touched, replaces one and removes another', async () => {
      const { user } = await edit();
      expect(rows().map(entry => entry.dataset.key)).toEqual(['MODE', 'OLD_TOKEN', 'SEARCH_TOKEN']);
      expect(row('SEARCH_TOKEN').getByTestId('agent-env-masked')).toBeVisible();
      fireEvent.change(row('MODE').getByRole('textbox', { name: 'Value of MODE' }), { target: { value: 'remote' } });
      await user.click(press('Save'));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(last(host, 'PATCH')).toMatchObject({ env: { MODE: 'remote' }, secret_env_keys: ['OLD_TOKEN', 'SEARCH_TOKEN'] });
      expect(last(host, 'PATCH')).not.toHaveProperty('secret_env');
      expect([...host.keychain.values()]).toEqual(['old', 'first']);

      await userOpensEdit(user);
      await user.click(row('OLD_TOKEN').getByRole('button', { name: 'Remove OLD_TOKEN' }));
      await user.click(row('SEARCH_TOKEN').getByRole('button', { name: 'Replace…' }));
      await user.type(row('SEARCH_TOKEN').getByLabelText('Value of SEARCH_TOKEN'), 'second');
      await user.click(press('Save'));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(last(host, 'PATCH')).toMatchObject({ secret_env_keys: ['SEARCH_TOKEN'], secret_env: { SEARCH_TOKEN: 'second' } });
      expect([...host.keychain]).toEqual([['notes SEARCH_TOKEN', 'second']]);
    });

    it('to an address: nothing of the command stays behind', async () => {
      const { user } = await edit();
      await user.click(dialog().getByRole('radio', { name: 'Address' }));
      await user.type(box('Address'), 'https://notes.example.test/mcp');
      await user.click(press('Save'));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(host.servers[0]).toMatchObject({ transport: 'streamable-http', command: '', cwd: '', env: {}, env_keys: [], secret_env_keys: [] });
      expect(host.keychain.size).toBe(0);
    });

    it('a bot that can’t be renamed leaves the server and its secret alone', async () => {
      host.bind('ada', 'Notes');
      const { user } = await edit();
      host.fail.set('PATCH /api/pa/bots/ada/connectors/binding-1', { status: 409, body: { error: 'conflict' } });
      await user.type(box('Name'), ' 2');
      await user.click(row('SEARCH_TOKEN').getByRole('button', { name: 'Replace…' }));
      await user.type(row('SEARCH_TOKEN').getByLabelText('Value of SEARCH_TOKEN'), 'second');
      await user.click(press('Save'));
      expect(await dialog().findByTestId('conn8-edit-error')).toHaveTextContent('Nothing was changed: conflict');
      expect(host.servers[0]!.name).toBe('Notes');
      expect(host.keychain.get('notes SEARCH_TOKEN')).toBe('first');
    });

    async function userOpensEdit(user: Page['user']) {
      await user.click(screen.getByTestId('conn8-title-menu'));
      await user.click(await screen.findByRole('menuitem', { name: 'Edit…' }));
    }
  });

  it('a secret the Keychain doesn’t give: what to do about it', async () => {
    host.servers = [command('notes', 'Notes', '/opt/tools/search-mcp', { secret_env_keys: ['SEARCH_TOKEN'] })];
    host.tests.notes = { status: 'unhealthy', ok: false, reason: 'secret_unavailable', detail: 'connector secret unavailable', tools: [], duration_ms: 4, latency_ms: 4, message: '' };
    const page = await openPage(host);
    await page.pick('notes');
    await page.user.click(screen.getByTestId('conn8-test'));
    await waitFor(() => expect(screen.getByTestId('conn8-note')).toHaveTextContent('The macOS Keychain didn’t give Gian its secret.'));
  });
});

it('with an older Host a command is as it was, and nothing it doesn’t know is sent', async () => {
  host.gateway = false;
  const { user } = await toCommand();
  expect(dialog().getByText(/Agents can’t use commands yet/)).toBeVisible();
  expect(dialog().queryByRole('textbox', { name: /Folder/ })).toBeNull();
  expect(dialog().queryByRole('button', { name: 'Add variable' })).toBeNull();
  await user.type(box('Command'), 'tools/search-mcp');
  await user.type(box('Variables'), 'LANG');
  await user.click(press('Add'));
  await dialog().findByRole('heading', { name: 'Search is added' });
  expect(Object.keys(last(host, 'POST')).sort()).toEqual(['args', 'command', 'description', 'env_keys', 'icon', 'name', 'transport', 'url']);
});
