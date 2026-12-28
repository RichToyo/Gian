/**
 * "+ Add" on the Connectors page, a step at a time: what it is, the server, the
 * bots, and the connector as it is then. By name and with the keyboard, as
 * somebody has it who doesn't see the page.
 */
import { screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { __resetFeedback } from '../src/feedback.js';
import { HOST_ANSWERS, TOKEN, type ConnectorsHost } from './fixtures/connectors-host.js';
import { ADA, asked, connectorsHost, openPage, server } from './connectors-page-utils.js';

let host: ConnectorsHost;
beforeEach(() => { __resetFeedback(); host = connectorsHost(); });

const dialog = () => within(screen.getByRole('dialog'));
const step = () => dialog().getByTestId('conn8-add-step').textContent;
const box = (name: string) => dialog().getByRole('textbox', { name });
const press = (name: string) => dialog().getByRole('button', { name });

async function start(props: Parameters<typeof openPage>[1] = {}) {
  const page = await openPage(host, props);
  await page.user.click(screen.getByRole('button', { name: 'Add connector' }));
  return page;
}

describe('a script that sends events', () => {
  it('goes from the name to a command to paste, with the keyboard alone', async () => {
    const { user, detail } = await openPage(host);
    screen.getByRole('button', { name: 'Add connector' }).focus();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('dialog', { name: 'Add connector' })).toBeVisible();
    expect(step()).toBe('Step 1 of 3: What it is');
    expect(dialog().getByRole('group', { name: 'What it does' })).toBeVisible();
    expect(dialog().getByRole('checkbox', { name: /Pushes events to a bot/ })).toBeChecked();
    expect(dialog().getByRole('checkbox', { name: /MCP server/ })).not.toBeChecked();
    expect(box('Name')).toHaveFocus();
    await user.keyboard('Door bell');
    await user.tab();
    expect(box('Description (optional)')).toHaveFocus();
    await user.keyboard('Somebody is at the door');
    await user.tab();
    // One stop for the icons; the arrows go through them.
    expect(dialog().getByRole('radio', { name: 'Webhook' })).toHaveFocus();
    await user.keyboard('{ArrowRight}{ArrowRight}{ArrowRight}');
    expect(dialog().getByRole('radio', { name: 'Bell' })).toBeChecked();
    await user.tab();
    expect(press('Cancel')).toHaveFocus();
    await user.tab();
    await user.keyboard('{Enter}');

    expect(step()).toBe('Step 2 of 3: The bots');
    expect(dialog().getByRole('group', { name: 'Which bots it reaches' })).toBeVisible();
    expect(dialog().getByRole('checkbox', { name: /Ada/ })).toHaveFocus();
    await user.keyboard(' ');
    await user.tab();
    expect(dialog().getByRole('checkbox', { name: /Ben/ })).toHaveFocus();
    await user.keyboard(' ');
    await user.tab();
    const wake = dialog().getByRole('switch', { name: 'Events wake the bot' });
    expect(wake).toHaveFocus();
    expect(wake).toHaveAccessibleDescription('Each event is a message to it, up to 12 a minute.');
    await user.keyboard(' ');
    expect(wake).toHaveAccessibleDescription('Events are only listed here. The bot isn’t told.');
    await user.tab();
    await user.tab();
    expect(press('Add')).toHaveFocus();
    await user.keyboard('{Enter}');

    expect(await dialog().findByRole('heading', { name: 'Door bell is ready' })).toHaveFocus();
    expect(step()).toBe('Step 3 of 3: Use it');
    expect(host.bindings.map(({ bot_id, name, description, icon, wake: may }) => ({ bot_id, name, description, icon, may }))).toEqual([
      { bot_id: 'ada', name: 'Door bell', description: 'Somebody is at the door', icon: 'bell', may: false },
      { bot_id: 'ben', name: 'Door bell', description: 'Somebody is at the door', icon: 'bell', may: false },
    ]);
    expect(dialog().getByRole('button', { name: 'Copy: Token for Ada' })).toBeVisible();
    expect(dialog().getByRole('button', { name: 'Copy: Token for Ben' })).toBeVisible();
    expect(dialog().getByTestId('conn8-snippet')).toHaveTextContent('/bots/ada/connectors/binding-1/send');
    // It is on the page behind it already.
    expect(detail()).toHaveAttribute('data-entry', 'inbound:door bell');
    await user.click(press('Done'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('button', { name: 'Add connector' })).toHaveFocus();
  });

  it('its token is covered, copied whole, and gone with the dialog', async () => {
    const { user, operations } = await start({ bots: [ADA] });
    await user.type(box('Name'), 'Door bell');
    await user.click(press('Next'));
    await user.click(dialog().getByRole('checkbox', { name: /Ada/ }));
    await user.click(press('Add'));
    await dialog().findByRole('heading', { name: 'Door bell is ready' });
    expect(document.body.innerHTML).not.toContain(TOKEN);
    expect(dialog().getByTestId('conn8-token-once')).toHaveTextContent('it isn’t shown again');
    await user.click(press('Copy: Token for Ada'));
    expect(await navigator.clipboard.readText()).toBe(TOKEN);
    await user.click(press('Show the token'));
    expect(dialog().getByTestId('conn8-token-ada')).toHaveTextContent(TOKEN);
    expect(dialog().getByTestId('conn8-snippet').textContent).not.toContain('pa1_');
    // A click beside it doesn't lose it.
    await user.click(document.querySelector('.ui-scrim')!);
    expect(screen.getByRole('dialog')).toBeVisible();
    await user.click(press('Done'));
    expect(document.body.innerHTML).not.toContain(TOKEN);
    expect(JSON.stringify({ ...localStorage, ...sessionStorage })).not.toContain(TOKEN);
    expect(operations.store.getPendingRuns()).toEqual([]);
  });

  it('says what is missing at the field, and goes there', async () => {
    const { user } = await start();
    await user.click(press('Next'));
    expect(box('Name')).toHaveFocus();
    expect(box('Name')).toBeInvalid();
    expect(box('Name')).toHaveAccessibleDescription('Give it a name.');
    await user.type(box('Name'), 'x');
    expect(box('Name')).toBeValid();
    await user.click(dialog().getByRole('checkbox', { name: /Pushes events/ }));
    await user.click(press('Next'));
    expect(dialog().getByRole('group', { name: 'What it does' })).toHaveAccessibleDescription('Choose at least one.');
    await user.click(dialog().getByRole('checkbox', { name: /Pushes events/ }));
    await user.click(press('Next'));
    await user.click(press('Add'));
    expect(dialog().getByRole('alert')).toHaveTextContent('Choose at least one bot.');
    expect(asked(host, 'POST')).toEqual([]);
    // Back keeps what was typed.
    await user.click(press('Back'));
    expect(box('Name')).toHaveValue('x');
  });

  it('a name that already sends events is added to on its page; one of a server becomes one with it', async () => {
    host.bind('ada', 'Builds');
    host.servers = [server('docs', 'Docs')];
    const { user, detail } = await start();
    await user.type(box('Name'), 'builds');
    await user.click(press('Next'));
    expect(box('Name')).toHaveAccessibleDescription('Builds already sends events. Open it to add a bot.');
    await user.clear(box('Name'));
    await user.type(box('Name'), 'Docs');
    expect(box('Name')).toHaveAccessibleDescription('Docs is there already. This is added to it.');
    // A second server with this name isn't.
    await user.click(dialog().getByRole('checkbox', { name: /MCP server/ }));
    await user.click(press('Next'));
    expect(box('Name')).toHaveAccessibleDescription('There is already an MCP server named Docs.');
    await user.click(dialog().getByRole('checkbox', { name: /MCP server/ }));
    await user.click(press('Next'));
    await user.click(dialog().getByRole('checkbox', { name: /Ben/ }));
    await user.click(press('Add'));
    await dialog().findByRole('heading', { name: 'Docs is ready' });
    expect(detail()).toHaveAttribute('data-entry', 'docs');
    expect(screen.getByTestId('conn8-row-docs')).toHaveAccessibleDescription(/Events · MCP · 1 bot/);
  });

  it('a bot that couldn’t be added is named, and tried again alone', async () => {
    const { user } = await start();
    await user.type(box('Name'), 'Builds');
    await user.click(press('Next'));
    await user.click(dialog().getByRole('checkbox', { name: /Ada/ }));
    await user.click(dialog().getByRole('checkbox', { name: /Ben/ }));
    host.fail.set('POST /api/pa/bots/ben/connectors', { status: 500, body: { error: 'disk full' } });
    await user.click(press('Add'));
    expect(await dialog().findByRole('alert')).toHaveTextContent('Ben couldn’t be added: disk full');
    expect(press('Copy: Token for Ada')).toBeVisible();
    await user.click(press('Try again'));
    await waitFor(() => expect(press('Copy: Token for Ben')).toBeVisible());
    expect(dialog().queryByRole('alert')).toBeNull();
    expect(asked(host, 'POST')).toEqual(['POST /api/pa/bots/ada/connectors', 'POST /api/pa/bots/ben/connectors', 'POST /api/pa/bots/ben/connectors']);
  });

  it('when none could be added nothing is called ready', async () => {
    const { user } = await start({ bots: [ADA] });
    await user.type(box('Name'), 'Builds');
    await user.click(press('Next'));
    await user.click(dialog().getByRole('checkbox', { name: /Ada/ }));
    host.fail.set('POST /api/pa/bots/ada/connectors', { status: 500, body: { error: 'disk full' } });
    await user.click(press('Add'));
    expect(await dialog().findByRole('alert')).toHaveTextContent('Ada: disk full');
    expect(step()).toBe('Step 2 of 3: The bots');
    await user.click(press('Add'));
    await dialog().findByRole('heading', { name: 'Builds is ready' });
  });

  it('says how much room there is before it runs out', async () => {
    host.limits = { ...host.limits, connectors: 10 };
    for (let n = 0; n < 8; n += 1) host.bind('ada', `Sensor ${n}`);
    const { user } = await start({ bots: [ADA, { ...ADA, id: 'ben', name: 'Ben' }, { ...ADA, id: 'cy', name: 'Cy' }, { ...ADA, id: 'di', name: 'Di' }] });
    await user.type(box('Name'), 'Builds');
    await user.click(press('Next'));
    const ada = dialog().getByRole('checkbox', { name: /Ada/ });
    expect(ada).toBeDisabled();
    expect(ada).toHaveAccessibleName('Ada Full: 8 of 8 connectors');
    expect(dialog().getByRole('checkbox', { name: 'Ben 0 of 8 connectors' })).toBeEnabled();
    await user.click(dialog().getByRole('checkbox', { name: /Ben/ }));
    await user.click(dialog().getByRole('checkbox', { name: /Cy/ }));
    expect(dialog().getByTestId('conn8-add-room')).toHaveTextContent('There is room for 2 more: Gian takes 10 in all.');
    expect(dialog().getByRole('checkbox', { name: /Di/ })).toBeDisabled();
    // One less makes room again.
    await user.click(dialog().getByRole('checkbox', { name: /Ben/ }));
    expect(dialog().getByRole('checkbox', { name: /Di/ })).toBeEnabled();
  });

  it('another bot is added from the connector’s page, in one step', async () => {
    host.bind('ada', 'Builds', { description: 'Tells when a build is done', icon: 'bell' });
    const { user } = await openPage(host);
    await user.click(screen.getByRole('button', { name: 'Add bot' }));
    expect(screen.getByRole('dialog', { name: 'Add a bot to Builds' })).toBeVisible();
    expect(dialog().queryByRole('checkbox', { name: /Ada/ })).toBeNull();
    await user.click(dialog().getByRole('checkbox', { name: /Ben/ }));
    await user.click(press('Add bot'));
    await dialog().findByRole('heading', { name: 'Builds is ready' });
    expect(host.bindings[1]).toMatchObject({ bot_id: 'ben', name: 'Builds', description: 'Tells when a build is done', icon: 'bell', wake: true });
  });
});

describe('an MCP server', () => {
  async function toServer(name = 'Notes') {
    const page = await start();
    await page.user.click(dialog().getByRole('checkbox', { name: /MCP server/ }));
    await page.user.click(dialog().getByRole('checkbox', { name: /Pushes events/ }));
    await page.user.type(box('Name'), name);
    await page.user.click(press('Next'));
    expect(step()).toBe('Step 2 of 3: The server');
    return page;
  }
  const NOT_YET = 'Agents can’t use commands yet. You can add one and test it.';
  /** Says that agents can't use it before anything is typed. */
  async function toCommand() {
    const page = await toServer();
    await page.user.click(dialog().getByRole('radio', { name: 'Command' }));
    expect(box('Command')).toHaveValue('');
    expect(dialog().getByText(NOT_YET).closest('[role="status"]')).not.toBeNull();
    return page;
  }

  it('is added as it was typed, looked up, and started only when somebody tests it', async () => {
    const { user } = await toCommand();
    await user.type(box('Command'), "/opt/tools/search-mcp --folder '/data/my notes'");
    await user.type(box('Variables'), 'SEARCH_TOKEN=abc123{Enter}LANGUAGE');
    await user.click(press('Add'));
    await dialog().findByRole('heading', { name: 'Notes is added' });
    // Of a variable only the name is kept.
    expect(host.servers[0]).toMatchObject({ command: '/opt/tools/search-mcp', args: ['--folder', '/data/my notes'], env_keys: ['SEARCH_TOKEN', 'LANGUAGE'] });
    expect(JSON.stringify(host.requests)).not.toContain('abc123');
    const result = dialog().getByTestId('conn8-add-server');
    await waitFor(() => expect(result).toHaveTextContent('Command found'));
    expect(result).toHaveTextContent(NOT_YET);
    expect(asked(host, 'POST').map(call => call.split('/').at(-1))).toEqual(['connectors', 'health']);
    await user.click(press('Test'));
    await waitFor(() => expect(result).toHaveTextContent(`HealthyIt works: 2 tools.${NOT_YET}`));
    expect(dialog().queryByTestId('conn8-send')).toBeNull();
  });

  it('at an address: it is checked, and says what is wrong', async () => {
    const { user } = await toServer('Docs');
    // What agents can use comes first, and nothing has to be explained about it.
    expect(dialog().getAllByRole('radio').map(kind => kind.textContent)).toEqual(['Address', 'Command']);
    expect(dialog().getByRole('radio', { name: 'Address' })).toBeChecked();
    expect(box('Address')).toHaveFocus();
    expect(dialog().getByTestId('conn8-add-not-yet')).toBeEmptyDOMElement();
    host.checks['server-1'] = HOST_ANSWERS.health_http_refused!;
    await user.type(box('Address'), 'https://docs.example.test/mcp');
    await user.click(press('Add'));
    await waitFor(() => expect(dialog().getByTestId('conn8-add-server')).toHaveTextContent('Not workingNothing answers at this address.'));
    expect(host.servers[0]).toMatchObject({ transport: 'streamable-http', url: 'https://docs.example.test/mcp', env_keys: [] });
    expect(dialog().getByRole('heading', { name: 'Docs is ready' })).toBeVisible();
    expect(dialog().queryByTestId('conn8-add-not-yet')).toBeNull();
  });

  it.each([
    ['Command', '', 'Enter the command that starts it.'],
    ['Command', '~/bin/mcp', 'Write the full path.'],
    ['Command', "mcp 'two words", 'A quote isn’t closed.'],
    ['Command', 'TOKEN=abc mcp', 'Variables go in the field below'],
    ['Address', '', 'Enter its address.'],
    ['Address', 'docs.example.test', 'starts with http:// or https://'],
    ['Address', 'https://me:secret@docs.example.test', 'Don’t put a password into the address'],
  ])('%s “%s”: %s', async (field, typed, why) => {
    const { user } = await toServer();
    await user.click(dialog().getByRole('radio', { name: field }));
    if (typed) await user.type(box(field), typed);
    await user.click(press('Add'));
    expect(box(field)).toHaveAccessibleDescription(expect.stringContaining(why));
    expect(box(field)).toHaveFocus();
    expect(asked(host, 'POST')).toEqual([]);
  });

  it('one the Host doesn’t take stays in the form, with what it said', async () => {
    const { user } = await toCommand();
    await user.type(box('Command'), '/opt/tools/mcp');
    host.fail.set('POST /api/connectors', { status: 400, body: { error: 'command is too long' } });
    await user.click(press('Add'));
    await waitFor(() => expect(box('Command')).toHaveAccessibleDescription(expect.stringContaining('command is too long')));
    expect(box('Command')).toHaveValue('/opt/tools/mcp');
  });

  it('that also sends events has both, and isn’t added twice when a bot fails', async () => {
    const { user, detail } = await start({ bots: [ADA] });
    await user.click(dialog().getByRole('checkbox', { name: /MCP server/ }));
    await user.type(box('Name'), 'Notes');
    await user.click(press('Next'));
    expect(step()).toBe('Step 2 of 4: The server');
    await user.click(dialog().getByRole('radio', { name: 'Command' }));
    await user.type(box('Command'), '/opt/tools/mcp');
    await user.click(press('Next'));
    await user.click(dialog().getByRole('checkbox', { name: /Ada/ }));
    host.fail.set('POST /api/pa/bots/ada/connectors', { status: 500, body: { error: 'disk full' } });
    await user.click(press('Add'));
    expect(await dialog().findByRole('alert')).toHaveTextContent('Ada couldn’t be added: disk full');
    await user.click(press('Try again'));
    await waitFor(() => expect(press('Copy: Token for Ada')).toBeVisible());
    expect(host.servers).toHaveLength(1);
    expect(detail()).toHaveTextContent(/^Notes.*Events · MCP/);
  });
});

describe('what was typed', () => {
  it('isn’t lost to a click beside the dialog, nor to Esc', async () => {
    const { user } = await start();
    await user.click(document.querySelector('.ui-scrim')!);
    expect(screen.queryByRole('dialog')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Add connector' }));
    await user.type(box('Name'), 'Builds');
    for (const leave of [() => user.click(document.querySelector('.ui-scrim')!), () => user.keyboard('{Escape}')]) {
      await leave();
      await user.click(screen.getByTestId('dialog-keep'));
      expect(box('Name')).toHaveValue('Builds');
    }
    await user.keyboard('{Escape}');
    await user.click(screen.getByTestId('dialog-discard-ok'));
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
