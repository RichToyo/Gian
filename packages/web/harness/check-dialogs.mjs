// Every dialog of the app in one table (v0.8.5), in the real App on made-up
// data in a headless browser. Of each: where the focus starts, that Tab stays
// in, which button Enter presses, that a press which starts in it and ends
// beside it does nothing, that with nothing typed a click beside it and Escape
// close it at once and the focus goes back to what opened it, and that with
// something typed both ask first and lose nothing, also after a step on or
// back. Nothing is sent: the press on a button is caught.
// Usage: node harness/check-dialogs.mjs [--url <a running harness server>] [--only <id,id>] [--shots <folder>]
// Pictures alone: --shots <folder> --look dark,1440x900
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { harnessAllow, harnessUrl, launchBrowser, offlinePage, parseArgs, startHarnessServer } from './acceptance/lib.mjs';
import { SCENES } from './acceptance/scenes.mjs';
import { botPage, cartSession, channel, click, clickFirst, hoverMessage, scope, settings, text, waitFor } from './acceptance/steps.mjs';

const args = parseArgs(process.argv.slice(2));
/** An item of the menu that opened last (its name may end with a shortcut). */
const item = name => async page => { await page.locator('[role="menuitem"]').filter({ hasText: name }).last().click(); };
const rightClick = selector => async page => { await page.locator(selector).first().click({ button: 'right' }); };
/** What the Host or another part of the app does by itself. */
const says = (path, call, ...rest) => async page => { await page.evaluate(async ([from, name, given]) => { void (await import(from))[name](...given); }, [path, call, rest]); };
const scene = (id, rest) => { const known = SCENES.find(one => one.id === id); return { query: known.query, page: known.page, ready: known.ready, viewport: known.viewport, steps: known.steps, ...rest }; };
const AGENT = [settings('agents'), click('agent-row-ag-codex')];
const BOT = [botPage, click('bot-title-menu')];
const FACTS = [botPage, click('bot-side-tab-memory'), waitFor('bot-facts-active')];
const FACT = [...FACTS, click('bot-fact-open-c3'), click('bot-fact-forget-c3'), waitFor('bot-fact-forget-what')];
const SLACK = [settings('slack-bridge'), waitFor('slack-bridge-page')];
const INBOUND = [settings('connectors'), click('conn8-filter-inbound'), click('[data-testid="conn8-row-inbound:build monitor"]'), waitFor('conn8-inbound'), clickFirst('[data-testid^="conn8-menu-"]')];
const ONE_PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const WAITING = {
  id: 'c1', status: 'pending', control_session_id: 'cart', schedule_id: null, resolved_at: null,
  expires_at: '2026-12-15T10:00:00.000Z', created_at: '2026-12-14T09:59:00.000Z', updated_at: '2026-12-14T09:59:00.000Z',
  payload: { name: 'Nightly check', prompt: 'Check the build.', prompt_summary: 'Check the build.', trigger: { kind: 'cron', expression: '0 2 * * *' }, trigger_summary: 'Every day at 02:00',
    timezone: 'UTC', misfire_policy: 'run_once', next_occurrences: ['2026-12-15T02:00:00.000Z'], risk_note: 'Runs with the permissions of the conversation.',
    control_session: { id: 'cart', title: 'Cart', agent_name: 'Codex', workspace_name: 'acme' } },
};

// `focus`: what has it at first (a test id, or the words of a button). `enter`: the button Enter presses ("-": none).
// `type`: the field to type into, `before`: steps on the way to it. `on`: a step on or back after something is typed.
// `stays`: only its own buttons close it.
const DIALOGS = [
  { id: 'new-bot', steps: [scope('bots'), click('bots8-new'), item('New local bot')], focus: 'Name', enter: '-', type: 'input' },
  { id: 'bot-rename', steps: [...BOT, item('Rename')], focus: 'bot-rename-input', enter: '-', type: '[data-testid="bot-rename-input"]' },
  { id: 'bot-instructions', query: '&im=rich', steps: [botPage, click('bot-title-menu'), item('Bot settings…'), click('gear-edit-instructions')], focus: 'bot-instructions-text', enter: 'a new line', type: 'textarea' },
  scene('bot-work-tidy', { id: 'bot-tidy', focus: 'Keep them', enter: 'Keep them' }),
  { id: 'bot-delete', steps: [...BOT, item('Delete bot…')], focus: 'Delete bot', enter: 'Delete bot' },
  { id: 'bot-fact-add', query: '&bots6=full&facts=1', steps: [...FACTS, click('bot-facts-add')], focus: 'bot-fact-content', enter: 'a new line', type: '[data-testid="bot-fact-subject"]' },
  { id: 'bot-fact-correct', query: '&bots6=full&facts=1', steps: [...FACTS, click('bot-fact-open-c3'), click('bot-fact-correct-c3')], focus: 'bot-fact-content', enter: 'a new line', type: 'textarea' },
  { id: 'bot-fact-forget', query: '&bots6=full&facts=1', steps: FACT, focus: 'Forget', enter: 'Forget' },
  { id: 'bot-fact-forgotten', query: '&bots6=full&facts=1', steps: [...FACT, click('bot-fact-forget-ok'), waitFor('bot-fact-forgotten')], focus: 'Done', enter: 'Done' },
  { id: 'channel-new', query: '&im=rich&groups=1', steps: [scope('im'), click('channel-create-row'), click('channel-browse-create')], focus: 'Name', enter: '-', type: 'input' },
  { id: 'channel-browse', query: '&im=rich&groups=1', steps: [scope('im'), click('channel-create-row')], focus: 'Search public channels', enter: '-' },
  scene('im-start-dm', { id: 'start-dm', focus: 'Search bots', enter: '-' }),
  scene('im-forward', { id: 'forward', focus: 'forward-search', enter: '-', before: [clickFirst('[data-testid^="forward-target-"], .ui-dialog [role="option"]')], type: '[data-testid="forward-note"]' }),
  { id: 'message-delete', query: '&im=rich&grouped=1', steps: [channel('build'), hoverMessage('build', 5), click('act-more-question'), item('Delete…')], focus: 'Delete', enter: 'Delete' },
  { id: 'workspace-new', query: '&agents=seed', steps: [settings('files'), click('settings-repo-new')], focus: 'Repo name', enter: '-', type: 'input' },
  { id: 'workspace-edit', query: '&agents=seed', steps: [settings('files'), clickFirst('[data-testid^="settings-repo-"] button'), item('Edit')], focus: 'Repo name', enter: '-', type: 'input' },
  { id: 'deleted-agent', query: '&panels=1&agents=seed&agentgone=1', steps: [cartSession], focus: 'deleted-agent-option-ag-codex', enter: 'deleted-agent-option-ag-codex' },
  { id: 'unsaved-file', clock: false, query: '&panels=1&preview=file', steps: [cartSession, click('session-side-tab-file'), async page => { await page.getByText('README.md').dblclick(); }, click('file-mode-source'), click('.monaco-editor .view-lines'), async page => { await page.keyboard.type('More. '); }, clickFirst('.rpanel button[aria-label^="Close"]')], focus: 'Save', enter: 'Save' },
  { id: 'avatar-crop', steps: [settings('profile'), click('avatar-mode-upload'), async page => { await page.setInputFiles('[data-testid="avatar-file"]', { name: 'me.png', mimeType: 'image/png', buffer: ONE_PIXEL }); }], focus: 'avatar-crop-stage', enter: 'Use image' },
  scene('appearance-save', { id: 'theme-save', focus: 'theme-name-field', enter: 'Save', type: 'input' }),
  scene('appearance-saved-menu', { id: 'theme-rename', steps: [...SCENES.find(one => one.id === 'appearance-saved-menu').steps, item('Rename')], focus: 'theme-name-field', enter: 'Save', type: 'input' }),
  { id: 'theme-import', steps: [settings('appearance'), click('theme-import')], focus: 'theme-import-field', enter: 'Apply', type: 'input, textarea' },
  scene('settings-automations-new', { id: 'automation-new', focus: 'auto8-new-name', enter: 'Save', type: '[data-testid="auto8-new-name"]' }),
  { id: 'automation-edit', query: '&automations=1&caps=mock', steps: [settings('automations'), waitFor('auto8-when'), click('auto8-title-menu'), item('Edit…')], focus: 'schedule-field-name', enter: '-', type: '[data-testid="schedule-field-name"]' },
  { id: 'schedule-unasked', steps: [scope('im'), says('/src/controllers/schedule-confirmations.ts', 'upsertScheduleConfirmation', WAITING)], focus: 'the dialog itself', enter: '-', stays: true },
  scene('settings-connectors-add', { id: 'connector-add', focus: 'conn8-add-name', enter: 'Next', type: '[data-testid="conn8-add-name"]', on: [click('conn8-add-next'), waitFor('conn8-add-back')] }),
  scene('connectors-again', { id: 'connector-again', focus: 'conn8-add-bot-inbox', enter: 'Set up', type: '[data-testid="conn8-add-events"]' }),
  { id: 'connector-edit', query: '&automations=1', steps: [...INBOUND.slice(0, -1), click('conn8-title-menu'), item('Edit…')], focus: 'conn8-add-name', enter: 'Save', type: '[data-testid="conn8-add-name"]' },
  { id: 'connector-token', query: '&automations=1', steps: [...INBOUND, item('New token…'), async page => { await page.locator('.ui-dialog-footer .ui-btn-danger, .ui-dialog-footer .ui-btn-primary').click(); await page.waitForSelector('[data-testid="conn8-new-token"]'); }], focus: 'Done', enter: 'Done', stays: true },
  scene('agents-add-dialog', { id: 'agent-add', focus: 'agent-create-integration', enter: 'Create Agent', before: [text('Use an existing HOME', false)], type: '.ui-dialog-body input.ui-input' }),
  scene('agents-restart', { id: 'agent-restart', focus: 'Save and restart', enter: 'Save and restart' }),
  scene('agents-unsaved', { id: 'agent-unsaved', focus: 'Keep editing', enter: 'Keep editing' }),
  scene('agents-px-rollback', { id: 'proxy-rollback', focus: 'Roll back to 0.8.0', enter: 'Roll back to 0.8.0' }),
  scene('agents-px-uninstall', { id: 'proxy-uninstall', focus: 'Uninstall', enter: 'Uninstall' }),
  scene('dialog-delete-agent', { id: 'agent-delete', focus: 'Delete', enter: 'Delete' }),
  { id: 'agent-launch-reset', query: '&agents=seed', steps: [settings('agents'), click('agent-row-ag-claude'), click('agent-launch-reset')], focus: 'Reset', enter: 'Reset' },
  scene('delegation-dialog', { id: 'delegation', focus: 'delegation-plan', enter: 'Save', type: '[data-testid="delegation-plan"]' }),
  { id: 'agent-login', query: '&agents=seed', steps: [settings('agents'), click('agent-row-ag-claude'), text('Home & login'), click('agent-login')], focus: 'Terminal input', enter: 'a new line', stays: true },
  scene('nine-login', { id: 'agent-login-account', focus: 'the dialog itself', enter: '-' }),
  { id: 'slack-connect', query: '&slack=connected', steps: [...SLACK, click('sb-part-bots'), click('sb-bot-connect-bot-03')], focus: 'sb-connect-copy', enter: 'sb-connect-copy', before: [click('sb-connect-next')], type: '[data-testid="sb-connect-bot-token"]', on: [click('sb-connect-back')] },
  scene('slack-bridge-app-connect', { id: 'slack-connect-made', focus: 'sb-connect-bot-token', enter: '-', type: 'input' }),
  { id: 'slack-replace', query: '&slack=error', steps: [...SLACK, click('sb-part-bots'), click('[data-testid="sb-bot-error-bot-02"] button')], focus: 'sb-replace-bot-token', enter: '-', type: '[data-testid="sb-replace-app-token"]' },
  { id: 'slack-tokens', query: '&slack=setup&slackmanage=first', steps: [...SLACK, click('sb-part-bots'), click('sb-setup-open')], focus: 'sb-setup-bot-input', enter: '-', type: '[data-testid="sb-setup-app-input"]' },
  { id: 'slack-tokens-replace', query: '&slack=connected', steps: [...SLACK, click('sb-part-bots'), click('sb-setup-more'), item('Replace tokens…')], focus: 'sb-setup-bot-input', enter: '-', type: '[data-testid="sb-setup-bot-input"]' },
  scene('slack-setup-member', { id: 'slack-member', focus: 'sb-owner-input', enter: '-', type: 'input' }),
  scene('slack-bridge-app-tokens', { id: 'slack-app-tokens', focus: 'sb-app-tokens-configuration', enter: '-', type: 'input' }),
  scene('slack-setup-remove', { id: 'slack-token-clear', focus: 'Remove', enter: 'Remove' }),
  scene('slack-setup-update', { id: 'slack-setup-update', focus: 'Update app', enter: 'Update app' }),
  scene('slack-left-app-delete', { id: 'slack-left-delete', focus: 'Delete Slack app', enter: 'Delete Slack app' }),
  scene('channel-delete', { id: 'channel-delete', focus: 'Delete channel', enter: 'Delete channel' }),
  scene('bot-delete-slack', { id: 'bot-delete-slack', focus: 'Delete bot', enter: 'Delete bot' }),
  scene('channel-browse-archived', { id: 'channel-browse-archived', focus: 'Search public channels', enter: '-' }),
  { id: 'slack-relay', query: '&slack=connected', steps: [...SLACK, click('sb-part-channels'), click('sb-relay-open')], focus: 'sb-relay-slack-id', enter: '-', type: '[data-testid="sb-relay-slack-id"]' },
  scene('slack-bridge-unbind', { id: 'slack-disconnect', focus: 'Disconnect', enter: 'Disconnect' }),
  scene('slack-bridge-stop-relay', { id: 'slack-stop-relay', focus: 'Stop relaying', enter: 'Stop relaying' }),
  scene('slack-bridge-app-update', { id: 'slack-app-update', focus: 'Replace manifest', enter: 'Replace manifest' }),
  { id: 'slack-app-delete', query: '&slack=apps', steps: [...SLACK, click('sb-part-bots'), click('sb-bot-more-bot-01'), item('Delete Slack app…')], focus: 'sb-app-delete-input', enter: '-', type: 'input' },
  { id: 'confirm', steps: [scope('im'), async page => { await page.focus('[data-testid="topbar-history"]'); }, says('/src/feedback.ts', 'confirm', { title: 'Delete it?', message: 'It is gone for good.', confirmLabel: 'Delete', danger: true })], focus: 'Delete', enter: 'Delete' },
  scene('menubar-settings', { id: 'menubar-clear', steps: [click('[aria-label="Settings"]'), item('Clear token stats…')], focus: 'Clear', enter: 'Clear' }),
];

const only = args.only?.split(',');
/** Only a picture of each: the mode, and the size the window gets once it is open. */
const [mode = 'light', size] = args.look?.split(',') ?? [];
const [width, height] = size?.split('x').map(Number) ?? [];
const list = DIALOGS.filter(one => !only || only.includes(one.id));
if (args.shots) await mkdir(args.shots, { recursive: true });
const server = args.url ? null : await startHarnessServer();
const base = args.url ?? server.base;
const browser = await launchBrowser();

const TOP = '.ui-scrim > .ui-dialog-frame';
const tops = page => page.locator(TOP).count();
/** What has the focus, in words: a test id, a name, or that it is nowhere. */
const focused = page => page.evaluate(top => {
  const at = document.activeElement;
  if (!at || at === document.body) return { name: 'nowhere', inside: false };
  const name = at.matches('button') && at.closest('.ui-dialog-footer') ? at.textContent.trim()
    : at.matches(top) ? 'the dialog itself' : at.getAttribute('data-testid') ?? at.getAttribute('aria-label') ?? (at.id && document.querySelector(`label[for="${CSS.escape(at.id)}"]`)?.textContent.trim()) ?? at.tagName.toLowerCase();
  return { name, inside: at.closest(top) === [...document.querySelectorAll(top)].pop() };
}, TOP);
/** Which button a key presses, without what it does. */
const pressed = async (page, key) => {
  await page.evaluate(() => {
    window.pressed_ = null;
    window.catch_ = event => { const button = event.target.closest?.('.ui-dialog button'); if (!button) return; window.pressed_ ??= button.closest('.ui-dialog-footer') ? button.textContent.trim() : button.dataset.testid ?? button.getAttribute('aria-label'); event.preventDefault(); event.stopImmediatePropagation(); };
    window.addEventListener('click', window.catch_, true);
  });
  await page.keyboard.press(key);
  await page.waitForTimeout(60);
  return page.evaluate(() => { window.removeEventListener('click', window.catch_, true); return window.pressed_ ?? '-'; });
};
/** Beside the dialog, on its veil: at the top left corner of the page. */
const beside = page => page.mouse.click(6, page.viewportSize().height - 6);

async function look(one) {
  const row = { id: one.id, focus: '?', enter: '?', wrong: [] };
  const must = (fine, words) => { if (!fine) row.wrong.push(words); };
  const at = async test => {
    const { page, context, pageErrors } = await offlinePage(browser, harnessAllow(new URL(base).origin), { clock: one.clock ?? true, colorScheme: mode, ...(one.viewport && { viewport: one.viewport }) });
    try {
      page.setDefaultTimeout(6000);
      await page.goto(harnessUrl(base, one, mode));
      await page.waitForSelector(one.ready ?? '[data-testid="topbar"]', { timeout: 30000 });
      await page.waitForTimeout(500);
      for (const step of one.steps) await step(page);
      await page.waitForSelector(TOP);
      await page.waitForTimeout(500);
      await test(page);
      must(pageErrors.length === 0, `page error: ${pageErrors[0]}`);
    } catch (error) {
      must(false, String(error?.message ?? error).split('\n').slice(0, 2).join(' '));
      if (args.shots) await page.screenshot({ path: join(args.shots, `${one.id}-failed.png`) }).catch(() => {});
    } finally { await context.close(); }
  };
  if (args.look) { await at(async page => { if (width) { await page.setViewportSize({ width, height }); await page.waitForTimeout(400); } await page.screenshot({ path: join(args.shots, `${one.id}.png`) }); }); return row; }
  const field = page => page.locator(TOP).first().locator(one.type).first();
  const write = async page => { if (one.value) await field(page).fill(one.value); else { await field(page).click(); await page.keyboard.type('x9'); } };
  await Promise.all([
    // Nothing typed: the keys, a press that starts inside, a click beside.
    at(async page => {
      const start = await focused(page);
      row.focus = start.name;
      must(start.inside, 'the focus is not in it');
      must(start.name === one.focus, `starts on "${start.name}", not on "${one.focus}"`);
      if (args.shots) await page.screenshot({ path: join(args.shots, `${one.id}.png`) });
      const text = await page.evaluate(() => document.activeElement.matches('textarea'));
      row.enter = text ? 'a new line' : await pressed(page, 'Enter');
      must(row.enter === one.enter, `Enter presses "${row.enter}", not "${one.enter}"`);
      if (text) await page.keyboard.press('Meta+z');
      for (const key of ['Tab', 'Shift+Tab']) for (let i = 0; i < 24; i += 1) {
        await page.keyboard.press(key);
        if (!(await focused(page)).inside) { must(false, `${key} leaves it`); break; }
      }
      const box = await page.locator(`${TOP} .ui-dialog-title`).last().boundingBox();
      await page.mouse.move(box.x + 4, box.y + box.height / 2);
      await page.mouse.down();
      await page.mouse.move(8, 300, { steps: 4 });
      await page.mouse.up();
      await page.waitForTimeout(80);
      must(await tops(page) === 1, 'a press that starts in it closes it');
      await beside(page);
      await page.waitForTimeout(250);
      must(await tops(page) === (one.stays ? 1 : 0), one.stays ? 'a click beside closes it' : 'a click beside does not close it at once');
      if (!one.stays) must((await focused(page)).name !== 'nowhere', 'the focus is nowhere afterwards');
    }),
    at(async page => {
      await page.keyboard.press('Escape');
      await page.waitForTimeout(250);
      must(await tops(page) === (one.stays ? 1 : 0), one.stays ? 'Escape closes it' : 'Escape does not close it at once');
      if (!one.stays) must((await focused(page)).name !== 'nowhere', 'the focus is nowhere after Escape');
    }),
    // Something typed: both ask, nothing is lost, and only "Discard" closes it.
    one.type && at(async page => {
      for (const step of one.before ?? []) await step(page);
      await write(page);
      const text = await field(page).inputValue();
      for (const leave of [() => page.keyboard.press('Escape'), () => beside(page)]) {
        await leave();
        await page.waitForTimeout(120);
        must(await page.getByTestId('dialog-discard').count() === 1, 'does not ask when something is typed');
        must((await focused(page)).name === 'Keep editing', 'the question starts on what throws the text away');
        await page.keyboard.press('Escape');
        await page.waitForTimeout(120);
        must(await tops(page) === 1 && await field(page).inputValue() === text, 'the text is gone after "Keep editing"');
      }
      if (one.on) {
        for (const step of one.on) await step(page);
        await page.waitForTimeout(200);
        await page.keyboard.press('Escape');
        await page.waitForTimeout(150);
        must(await page.getByTestId('dialog-discard').count() === 1, 'does not ask after a step');
      } else { await page.keyboard.press('Escape'); await page.waitForTimeout(120); }
      await page.getByTestId('dialog-discard-ok').click();
      await page.waitForTimeout(250);
      must(await tops(page) === 0, '"Discard" does not close it');
    }),
  ]);
  row.typed = one.type ? (one.on ? 'asks, also after a step' : 'asks') : 'nothing to type';
  row.beside = one.stays ? 'stays' : 'closes';
  return row;
}

const rows = [];
let next = 0;
await Promise.all(Array.from({ length: 5 }, async () => { while (next < list.length) { const i = next; next += 1; rows[i] = await look(list[i]); } }));
await Promise.race([browser.close(), new Promise(done => setTimeout(done, 2000))]);
if (server) await Promise.race([server.close(), new Promise(done => setTimeout(done, 1500))]);
console.log('| Dialog | Focus starts on | Enter | Nothing typed: Escape, a click beside | Something typed |\n|---|---|---|---|---|');
for (const row of rows) console.log(`| ${row.id} | ${row.focus} | ${row.enter} | ${row.beside} | ${row.typed} |`);
const wrong = rows.flatMap(row => [...new Set(row.wrong)].map(words => `${row.id}: ${words}`));
console.log(`\n${rows.length} dialogs, ${wrong.length} wrong`);
for (const words of wrong) console.log(`  ${words}`);
process.exit(wrong.length ? 1 : 0);
