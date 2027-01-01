/**
 * Connectors that end by themselves (v0.8.8, `paLifecycleV2`): asked for when one
 * is made, what is left of it, and what the page does with one that ended.
 */
import { act, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { formatDayTime } from '@gian/shared';
import { notifyConnectorsChanged } from '../src/bots/connectors-changed.js';
import { BotPane } from '../src/botsv8/BotPane.js';
import { __resetFeedback, getSnapshot, resolveConfirm } from '../src/feedback.js';
import { ANSWERS } from './fixtures/bot-work-host.js';
import { EndingHost } from './fixtures/connector-ends-host.js';
import { connectorsFetch, iso } from './fixtures/connectors-host.js';
import { ADA, BEN, CODING, asked, inApp, openPage } from './connectors-page-utils.js';
import { choose } from './select.js';
import { mockFetch } from './setup.js';

const HOUR = 3_600_000;
const later = (ms: number) => iso(-ms);
let host: EndingHost;
const serve = () => {
  host.onChanged = botId => act(() => notifyConnectorsChanged(botId));
  mockFetch(connectorsFetch(host, url => (url === '/api/pa/bots' ? new Response(JSON.stringify({ bots: [], agents: [] })) : null)));
};
beforeEach(() => { __resetFeedback(); host = new EndingHost(); serve(); });

const dialog = () => within(screen.getByTestId('conn8-add'));
const over = async (id: string) => within(await screen.findByTestId(`conn8-binding-${id}`));
const made = () => host.requests.filter(({ method, path }) => method === 'POST' && path.endsWith('/connectors')).map(({ body }) => body as Record<string, unknown>);
const answer = async (yes: boolean, says: RegExp) => {
  await waitFor(() => expect(getSnapshot().confirms).toHaveLength(1));
  const [question] = getSnapshot().confirms;
  expect(`${question!.title} ${question!.message}`).toMatch(says);
  await act(async () => { resolveConfirm(question!.id, yes); });
};

describe('the Host in memory says what the real one said', () => {
  const plain = ({ id: _id, credential_version: _v, created_at: _c, updated_at: _u, send_command: _s, curl_command: _k, ...binding }: Record<string, unknown>) => ({
    ...binding, bot_id: 'b1',
    // A moment is there or not; how many seconds are left depends on when it was asked.
    ...Object.fromEntries(['expires_at', 'revoked_at', 'lastHeartbeatAt', 'lastSeenAt', 'lastEventAt'].filter(key => key in binding).map(key => [key, binding[key] === null ? null : 'a moment'])),
    ...(typeof binding.remaining_seconds === 'number' && binding.remaining_seconds > 0 && { remaining_seconds: Math.round(binding.remaining_seconds / 60) }),
    recentEvents: (binding.recentEvents as Array<{ time: string }>).map(event => ({ ...event, time: 'a moment' })),
  });
  const send = (method: string, path: string, body?: unknown) => {
    const { status, body: said } = host.respond(path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })!;
    return { status, body: said as Record<string, unknown> };
  };
  const at = '/api/pa/bots/b1/connectors';

  it('of one with an end, of one that ended, and of ends it doesn’t take', () => {
    const ids: Record<string, string> = {};
    for (const name of ['bound_both', 'bound_number', 'bound_time', 'bound_none'] as const) {
      const said = send('POST', at, ANSWERS[name]!.sent);
      expect(said.status).toBe(ANSWERS[name]!.status);
      const binding = said.body.binding as Record<string, unknown>;
      ids[name] = String(binding.id);
      expect(plain(binding), name).toEqual(plain(ANSWERS[name]!.body.binding as Record<string, unknown>));
    }
    host.event(ids.bound_number!, { kind: 'heartbeat' });
    host.event(ids.bound_number!, { kind: 'heartbeat', result: 'repeated', count: 1 });
    host.event(ids.bound_number!, { kind: 'build.done' });
    host.event(ids.bound_number!, { kind: 'build.done' });
    Object.assign(host.bindings.find(({ id }) => id === ids.bound_time)!, { expires_at: iso(1000) });
    host.end(ids.bound_time!);
    const listed = (body: Record<string, unknown>) => (body.bindings as Array<Record<string, unknown>>).filter(({ name }) => !['Build monitor', 'Backup script'].includes(String(name))).map(plain);
    const list = send('GET', at).body;
    expect(listed(list)).toEqual(listed(ANSWERS.connectors!.body));
    // The two others in the record are live ones; what ended is no part of the number.
    expect((list.usage as { connectors: number }).connectors + 2).toBe((ANSWERS.connectors!.body.usage as { connectors: number }).connectors);

    const same = (name: string, said: { status: number; body: unknown }) => {
      const words = (value: unknown) => JSON.stringify(value).replaceAll(ids.bound_number!, 'c-bound_number');
      expect([said.status, words(said.body)], name).toEqual([ANSWERS[name]!.status, words(ANSWERS[name]!.body)]);
    };
    same('over_wake', send('PATCH', `${at}/${ids.bound_number}`, ANSWERS.over_wake!.sent));
    same('over_rename', send('PATCH', `${at}/${ids.bound_number}`, ANSWERS.over_rename!.sent));
    same('over_rotate', send('POST', `${at}/${ids.bound_number}/rotate`, {}));
    const again = send('POST', at, { name: 'Three events', wake: false, max_events: 5 });
    expect([again.status, plain(again.body.binding as Record<string, unknown>)]).toEqual([ANSWERS.again!.status, plain(ANSWERS.again!.body.binding as Record<string, unknown>)]);
    same('over_revoke', send('POST', `${at}/${ids.bound_number}/revoke`, {}));
    expect(listed(send('GET', at).body)).toEqual(listed(ANSWERS.connectors_after!.body));
    for (const name of ['bad_zero_seconds', 'bad_too_long', 'bad_zero_events', 'bad_too_many', 'bad_both_times']) same(name, send('POST', at, ANSWERS[name]!.sent));
  });
});

describe('making one', () => {
  async function toBots(name = 'Builds') {
    const page = await openPage(host);
    await page.user.click(screen.getByTestId('conn8-add-button'));
    await page.user.type(dialog().getByTestId('conn8-add-name'), name);
    await page.user.click(dialog().getByTestId('conn8-add-next'));
    await page.user.click(await dialog().findByRole('checkbox', { name: /Ada/ }));
    return page;
  }
  const next = () => screen.getByTestId('conn8-add-next');

  it('has no end when nothing is typed, as before', async () => {
    const { user } = await toBots();
    await user.click(next());
    await dialog().findByRole('heading', { name: 'Builds is ready' });
    expect(Object.keys(made()[0]!).sort()).toEqual(['description', 'icon', 'name', 'wake']);
  });

  it('ends after a time, after a number of events, or whichever comes first', async () => {
    const { user } = await toBots();
    const time = dialog().getByRole('textbox', { name: 'How long' });
    const events = dialog().getByRole('textbox', { name: 'Ends after so many events (optional)' });
    expect(dialog().getByRole('group', { name: 'Ends after some time (optional)' })).toHaveAccessibleDescription(/nothing starts it again. Left empty, it goes on\.$/);
    expect(events).toHaveAccessibleDescription('Each event it takes counts, heartbeats too. The same event sent again doesn’t.');
    await user.type(time, '36');
    choose(dialog().getByTestId('conn8-add-unit'), 'hours');
    await user.type(events, '1,500');
    await user.click(next());
    await dialog().findByRole('heading', { name: 'Builds is ready' });
    expect(made()).toEqual([{ name: 'Builds', wake: true, description: '', icon: '', ttl_seconds: 36 * 3600, max_events: 1500 }]);
    // What the Host said it is, beside the token.
    expect(dialog().getByText(/^Ends .* \(in 36 h\) · 1,500 of 1,500 events left$/)).toBeVisible();
    // The heartbeat is one of the events, so that isn't said the other way round.
    expect(dialog().getByText(/it is one of the 1,500 events after which this connector ends\.$/)).toBeVisible();
    expect(dialog().queryByText(/doesn’t count as an event/)).toBeNull();
  });

  it('says of several bots that each has its own count, and gives each the same end', async () => {
    const { user } = await toBots();
    await user.click(dialog().getByRole('checkbox', { name: /Ben/ }));
    const events = dialog().getByRole('textbox', { name: 'Ends after so many events (optional)' });
    expect(events).toHaveAccessibleDescription(/Each bot has its own count\.$/);
    await user.type(events, '20{Enter}');
    await dialog().findByRole('heading', { name: 'Builds is ready' });
    expect(made().map(({ max_events }) => max_events)).toEqual([20, 20]);
  });

  it.each([
    ['0', 'days', '', 'How long', 'Enter a whole number from 1 to 3,650, or leave it empty.'],
    ['3651', 'days', '', 'How long', 'Enter a whole number from 1 to 3,650, or leave it empty.'],
    ['87,601', 'hours', '', 'How long', 'Enter a whole number from 1 to 87,600, or leave it empty.'],
    ['1.5', 'hours', '', 'How long', 'Enter a whole number from 1 to 87,600, or leave it empty.'],
    ['a day', 'days', '5', 'How long', 'Enter a whole number from 1 to 3,650, or leave it empty.'],
    ['', 'days', '-3', 'Ends after so many events (optional)', 'Enter a whole number from 1 to 2,147,483,647, or leave it empty.'],
    ['1', 'days', '2147483648', 'Ends after so many events (optional)', 'Enter a whole number from 1 to 2,147,483,647, or leave it empty.'],
  ])('%s %s and "%s" events: says so at the field and makes nothing', async (time, unit, events, field, says) => {
    const { user } = await toBots();
    if (time) await user.type(dialog().getByTestId('conn8-add-time'), time);
    choose(dialog().getByTestId('conn8-add-unit'), unit);
    if (events) await user.type(dialog().getByTestId('conn8-add-events'), events);
    await user.click(next());
    expect(dialog().getAllByRole('alert').map(alert => alert.textContent)).toEqual([says]);
    const wrong = dialog().getByRole('textbox', { name: field });
    expect(wrong).toHaveFocus();
    expect(wrong).toBeInvalid();
    expect(made()).toEqual([]);
    // It goes with the next word that is typed.
    await user.clear(wrong);
    expect(dialog().queryByRole('alert')).toBeNull();
  });

  it('a Host from before is neither asked for an end nor sent one', async () => {
    host.ends = false;
    const { user } = await toBots();
    expect(dialog().queryByTestId('conn8-add-ends')).toBeNull();
    expect(dialog().queryByTestId('conn8-add-events')).toBeNull();
    await user.click(next());
    await dialog().findByRole('heading', { name: 'Builds is ready' });
    expect(Object.keys(made()[0]!).sort()).toEqual(['description', 'icon', 'name', 'wake']);
  });

  it.each(['conn8-add-events', 'conn8-add-time'])('an end that was typed isn’t lost to Escape (%s)', async field => {
    host.bind('ada', 'Builds');
    const { user } = await openPage(host);
    await user.click(screen.getByTestId('conn8-add-bot'));
    await user.type(dialog().getByTestId(field), '5');
    await user.keyboard('{Escape}');
    expect(screen.getByTestId('conn8-add')).toBeVisible();
  });
});

describe('what is left', () => {
  it('is on each bot’s row and goes down with each event, heartbeats too', async () => {
    const soon = later(5 * HOUR);
    const both = host.ending('ada', 'Builds', { expires_at: soon, max_events: 3, accepted_events: 0 });
    const free = host.bind('ben', 'Builds');
    await openPage(host);
    const left = () => screen.getByTestId(`conn8-left-${both.id}`).textContent;
    expect(left()).toBe(`Ends ${formatDayTime(Date.parse(soon))} (in 5 h) · 3 of 3 events left`);
    expect(screen.queryByTestId(`conn8-left-${free.id}`)).toBeNull();
    act(() => host.event(both.id, { kind: 'heartbeat' }));
    await waitFor(() => expect(left()).toMatch(/2 of 3 events left$/));
    act(() => host.event(both.id, { kind: 'heartbeat', result: 'repeated' }));
    act(() => host.event(both.id, { kind: 'build.done' }));
    await waitFor(() => expect(left()).toMatch(/1 of 3 events left$/));
  });

  it.each([[29_000, 'less than a minute'], [80_000, '1 min'], [59 * 60_000, '59 min'], [23.7 * HOUR, '24 h'], [24 * HOUR - 500, '24 h'], [47 * HOUR, '47 h'], [48 * HOUR, '2 d'], [10 * 24 * HOUR, '10 d']])('of %i ms reads "in %s"', async (ms, words) => {
    const one = host.ending('ada', 'Builds', { expires_at: later(ms) });
    await openPage(host);
    expect(screen.getByTestId(`conn8-left-${one.id}`)).toHaveTextContent(`(in ${words})`);
  });

  it('is nothing once its time is up, also before the Host has said so', async () => {
    const one = host.ending('ada', 'Builds', { expires_at: iso(100) });
    await openPage(host);
    expect(screen.getByTestId(`conn8-left-${one.id}`)).toHaveTextContent(/^Its time is up$/);
  });
});

describe('one that ended', () => {
  it('while the page is open: stays in the list with its reason, and nothing starts it again', async () => {
    const one = host.ending('ada', 'Builds', { max_events: 2, accepted_events: 1, recentEvents: [] });
    const { user } = await openPage(host);
    expect((await over(one.id)).getByRole('switch')).toBeVisible();
    act(() => host.event(one.id, { kind: 'build.done' }));
    expect(await screen.findByTestId(`conn8-over-${one.id}`)).toHaveTextContent(/^It took all of its 2 events: \d/);
    const row = await over(one.id);
    expect(row.getByText('Ended')).toBeVisible();
    expect(row.queryByRole('switch')).toBeNull();
    expect(row.getByTestId(`conn8-life-${one.id}`)).toHaveTextContent('Last event just now');
    await user.click(row.getByRole('button', { name: 'More for Ada' }));
    expect(screen.getAllByRole('menuitem').map(item => item.textContent)).toEqual(['Copy ID', 'Take off the list…']);
    await user.keyboard('{Escape}');
    // The list, the header and the commands say it too.
    expect(await screen.findByTestId('conn8-row-inbound:builds')).toHaveAccessibleDescription('Events · Ended · just now');
    expect(within(screen.getByTestId('conn8-row-inbound:builds')).getByRole('img', { name: 'Ended' })).toBeVisible();
    expect(screen.getByTestId('conn8-about')).toHaveTextContent(/^Events · Ended · Last event/);
    await user.click(screen.getByTestId('conn8-tab-send'));
    expect(screen.getByTestId('conn8-send-over')).toHaveTextContent('What a script sends here is refused.');
    expect(screen.queryByTestId('conn8-send')).toBeNull();
    // Its events stay to be read.
    await user.click(screen.getByTestId('conn8-tab-events'));
    expect(screen.getAllByTestId('conn8-event')).toHaveLength(1);
    // Nothing is left to change either.
    await user.click(screen.getByTestId('conn8-title-menu'));
    expect(screen.queryByRole('menuitem', { name: 'Edit…' })).toBeNull();
    expect(asked(host, 'PATCH', 'POST').filter(path => path.includes('/pa/'))).toEqual([]);
  });

  it('in the middle of a change: says that, in words', async () => {
    const one = host.ending('ada', 'Builds', { expires_at: later(HOUR) });
    const { user, menu } = await openPage(host);
    const tell = host.onChanged;
    host.onChanged = () => undefined;
    await menu('New token…', `conn8-menu-${one.id}`);
    host.end(one.id);
    host.onChanged = tell;
    await user.click((await over(one.id)).getByRole('switch'));
    await answer(true, /^New token for Ada\?/);
    await waitFor(() => expect(getSnapshot().toasts.map(toast => [toast.title, toast.message])).toEqual(expect.arrayContaining([
      ['Couldn’t change it', 'It ended in the meantime.'], ['Couldn’t get a new token', 'It ended in the meantime.'],
    ])));
    expect(await screen.findByTestId(`conn8-over-${one.id}`)).toHaveTextContent(/^Its time was up: /);
  });

  it.each([
    [{ revocation_reason: 'ttl_expired', expires_at: iso(HOUR) }, /^Its time was up: /],
    [{ revocation_reason: 'max_events_reached', max_events: 1 }, /^It took the one event it was made for: /],
    [{ revocation_reason: 'max_events_reached', max_events: 5000 }, /^It took all of its 5,000 events: /],
    [{ revocation_reason: 'something_new' }, /^Since /],
  ])('says why: %o', async (extra, says) => {
    const at = iso(HOUR);
    const one = host.ending('ada', 'Builds', { ...extra, revoked_at: at });
    await openPage(host);
    const words = (await over(one.id)).getByTestId(`conn8-over-${one.id}`).textContent!;
    expect(words).toMatch(says);
    expect(words.endsWith(formatDayTime(Date.parse(at)))).toBe(true);
  });

  it('is set up again as it was, as a new one', async () => {
    const old = host.ending('ada', 'Builds', {
      wake: false, description: 'Tells when a build is done', icon: 'bell', created_at: iso(5 * 24 * HOUR), expires_at: iso(2 * 24 * HOUR), max_events: 40, revoked_at: iso(2 * 24 * HOUR), revocation_reason: 'ttl_expired',
    });
    const { user } = await openPage(host);
    await user.click((await over(old.id)).getByRole('button', { name: 'Set up again…' }));
    expect(screen.getByRole('dialog', { name: 'Set up Builds again' })).toBeVisible();
    expect(dialog().getByRole('checkbox', { name: /Ada/ })).toBeChecked();
    expect(dialog().getByRole('checkbox', { name: /Ben/ })).not.toBeChecked();
    expect(dialog().getByRole('switch')).not.toBeChecked();
    expect(dialog().getByTestId('conn8-add-time')).toHaveValue('3');
    expect(dialog().getByTestId('conn8-add-unit')).toHaveTextContent('days');
    expect(dialog().getByTestId('conn8-add-events')).toHaveValue('40');
    await user.click(dialog().getByRole('button', { name: 'Set up' }));
    await dialog().findByRole('heading', { name: 'Builds is ready' });
    expect(made()).toEqual([{ name: 'Builds', wake: false, description: 'Tells when a build is done', icon: 'bell', ttl_seconds: 3 * 86_400, max_events: 40 }]);
    await user.click(screen.getByTestId('conn8-add-next'));
    // Both are there: the new one first, and nothing more to offer beside the old one.
    const rows = within(screen.getByTestId('conn8-inbound')).getAllByTestId(/^conn8-binding-/);
    expect(rows.map(row => row.hasAttribute('data-over'))).toEqual([false, true]);
    expect((await over(old.id)).queryByRole('button', { name: 'Set up again…' })).toBeNull();
    expect(await screen.findByTestId('conn8-row-inbound:builds')).toHaveAccessibleDescription(/^Events · 1 bot · /);
  });

  it('a Host that has become an older one gets no end from what stood there', async () => {
    host.ends = false;
    const old = host.ending('ada', 'Builds', { max_events: 4, revoked_at: iso(HOUR), revocation_reason: 'max_events_reached' });
    const { user } = await openPage(host);
    await user.click((await over(old.id)).getByRole('button', { name: 'Set up again…' }));
    host.bindings = [];
    expect(dialog().queryByTestId('conn8-add-events')).toBeNull();
    await user.click(screen.getByTestId('conn8-add-next'));
    await dialog().findByRole('heading', { name: 'Builds is ready' });
    expect(Object.keys(made()[0]!).sort()).toEqual(['description', 'icon', 'name', 'wake']);
  });

  it('is no bot that the connector still reaches', async () => {
    const old = host.ending('ada', 'Builds', { max_events: 1, revoked_at: iso(HOUR), revocation_reason: 'max_events_reached' });
    const live = host.bind('ben', 'Builds');
    const { menu } = await openPage(host);
    // Ada can have one again, so there is somebody to add.
    expect(screen.getByRole('button', { name: 'Add bot' })).toBeVisible();
    await menu('Delete…');
    await answer(false, /Its scripts stop working at once\.$/);
    act(() => { host.bind('ada', 'Builds'); host.onChanged('ada'); });
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Add bot' })).toBeNull());
    await menu('Delete…');
    await answer(true, /for all 2 bots\.$/);
    // What ended goes with the connector.
    await waitFor(() => expect(screen.queryByTestId('conn8-row-inbound:builds')).toBeNull());
    expect(asked(host, 'POST')).toEqual(expect.arrayContaining([old, live].map(({ bot_id, id }) => `POST /api/pa/bots/${bot_id}/connectors/${id}/revoke`)));
  });

  it('alone is deleted with other words', async () => {
    host.ending('ada', 'Builds', { max_events: 1, revoked_at: iso(HOUR), revocation_reason: 'max_events_reached' });
    const { menu } = await openPage(host);
    await menu('Delete…');
    await answer(true, /It has ended already\./);
    await waitFor(() => expect(screen.queryByTestId('conn8-row-inbound:builds')).toBeNull());
  });

  it('nothing was typed yet: the dialog closes without a question', async () => {
    const old = host.ending('ada', 'Builds', { max_events: 4, revoked_at: iso(HOUR), revocation_reason: 'max_events_reached' });
    const { user } = await openPage(host);
    await user.click((await over(old.id)).getByRole('button', { name: 'Set up again…' }));
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByTestId('conn8-add')).toBeNull());
  });

  it('gives its name and its place back', async () => {
    host.limits = { ...host.limits, connectors_per_bot: 1 };
    host.ending('ada', 'Builds', { max_events: 1, revoked_at: iso(HOUR), revocation_reason: 'max_events_reached' });
    const { user } = await openPage(host);
    await user.click(screen.getByTestId('conn8-add-button'));
    await user.type(dialog().getByTestId('conn8-add-name'), 'Builds');
    await user.click(dialog().getByTestId('conn8-add-next'));
    await user.click(await dialog().findByRole('checkbox', { name: 'Ada 0 of 1 connectors' }));
    await user.click(screen.getByTestId('conn8-add-next'));
    await dialog().findByRole('heading', { name: 'Builds is ready' });
  });

  it('leaves the list when somebody says so, and asks first', async () => {
    const old = host.ending('ada', 'Builds', { max_events: 1, revoked_at: iso(HOUR), revocation_reason: 'max_events_reached' });
    host.bind('ben', 'Builds');
    const { menu } = await openPage(host);
    await menu('Take off the list…', `conn8-menu-${old.id}`);
    await answer(false, /^Take Builds for Ada off the list\? It has ended already\./);
    expect(asked(host, 'POST')).toEqual([]);
    await menu('Take off the list…', `conn8-menu-${old.id}`);
    await answer(true, /Its last events leave this page with it\.$/);
    await waitFor(() => expect(screen.queryByTestId(`conn8-binding-${old.id}`)).toBeNull());
    expect(asked(host, 'POST')).toEqual([`POST /api/pa/bots/ada/connectors/${old.id}/revoke`]);
  });

  it('isn’t in the way of a new name for the others', async () => {
    host.ending('ada', 'Builds', { max_events: 1, revoked_at: iso(HOUR), revocation_reason: 'max_events_reached' });
    const live = host.bind('ben', 'Builds');
    const { user, menu } = await openPage(host);
    await menu('Edit…');
    const form = within(screen.getByTestId('conn8-edit'));
    expect(form.getByText('What has ended stays as it was.')).toBeVisible();
    await user.clear(form.getByTestId('conn8-add-name'));
    await user.type(form.getByTestId('conn8-add-name'), 'Build bell');
    await user.click(form.getByTestId('conn8-edit-save'));
    await waitFor(() => expect(screen.queryByTestId('conn8-edit')).toBeNull());
    expect(asked(host, 'PATCH')).toEqual([`PATCH /api/pa/bots/ben/connectors/${live.id}`]);
  });

  it('is said in the bot’s Plugins as well, after what still runs', async () => {
    host.ending('ada', 'Night build', { max_events: 1, revoked_at: iso(HOUR), revocation_reason: 'max_events_reached' });
    host.bind('ada', 'Builds');
    render(inApp(<BotPane bot={ADA} detail={null} tab="plugin" sessions={[CODING]} onOpenMessages={vi.fn()} openWorkerId={null} onOpenWorker={vi.fn()} onOpenSession={vi.fn()} onOpenMemory={vi.fn()} />).node);
    const list = within(await screen.findByTestId('botpane-connectors'));
    await waitFor(() => expect(list.getAllByRole('listitem').map(row => row.textContent)).toEqual([
      expect.stringMatching(/^Builds.*Wakes bot$/), expect.stringMatching(/^Night buildIt took the one event it was made for: .*Ended$/),
    ]));
  });
});

