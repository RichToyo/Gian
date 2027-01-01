// 0.8.2 acceptance scene registry (WS-0). One line per scene.
//
// Fields:
//   id       unique, kebab-case; file names are `<id>-light.png` / `<id>-dark.png`
//   surface  the audit.md §4 surface it covers (the README's master list)
//   query    extra harness parameters after `?host=channels&theme=…`
//            (see the header of harness/app-conversations.tsx)
//   steps    walk from the loaded App to the state (helpers in steps.mjs)
//   mockup   `<mockup file without .html>#<state>` for the spec mockups, or
//            `skins#<scene>` for the skins preview in the default skin;
//            omit it for a baseline-only scene
//   host     `today` plays a Host without conversations (default `channels`)
//   keepMouse  keep the pointer where the last step left it (hover states)
//   settle   extra wait in ms before the shot (default 900)
//   skip     a reason; the scene is listed but never shot
//
// To add a scene: append one line, then run
//   node packages/web/harness/acceptance/shoot.mjs --only <id> --probe
// and check the shot and its page errors before you commit it.
import { botPage, botPageClick, cartSession, channel, click, clickFirst, composer, fill, hover, hoverMessage, imUtility, key, openThread, palette, pause, pinSummary, scope, scrollSettingsTo, scrollTo, settings, text, type, waitFor } from './steps.mjs';

const IM = '&im=rich&reactions=1&receipts=full';
// v0.8.2 WS-5b: #Build with today's times and the mockup's grouping (harness `&grouped=1`).
const IM_GROUPED = `${IM}&grouped=1`;
// Settings › Slack Bridge (WS-3d): `&slack=<scenario>` seeds the fixture Host (slack-bridge-seed.ts).
// 0.8.3 WS-4 shows the page again, behind `features.slackBridge`.
const includeSlackBridge = true;
const SB = settings('slack-bridge');
const SB_PAGE = waitFor('slack-bridge-page');
const SB_BOTS = click('sb-part-bots');
// v0.8.6 (`&nine=`): a new session with one of the Agents, and the session of one.
const nineNew = agent => async page => {
  await page.keyboard.press('Meta+n');
  await click('ns-agent-picker')(page);
  await click(`ns-agent-option-nine-${agent}`)(page);
  await page.waitForTimeout(700);
};
const nineSession = agent => async page => {
  await scope('bots')(page);
  const repo = page.locator('[data-testid="bots8-repo:acme"] > button[aria-expanded]');
  if ((await repo.getAttribute('aria-expanded')) !== 'true') await repo.click();
  await click(`[data-testid="bots8-session:nine-session-${agent}"]`)(page);
  await page.waitForSelector('[data-testid="session-frame"]', { timeout: 15000 });
};
/** A message there, and what became of it; `after` the sign-in, on coming back to the window. */
const nineSay = (box, words) => async page => {
  await page.locator(box).click();
  await page.keyboard.type(words);
  await page.keyboard.press('Enter');
  await page.waitForTimeout(1500);
};
/** Opens the tasks of `&botwork=all` whose Workers have something to say. */
const WORKERS = ['ask', 'long'].map(id => clickFirst(`[data-testid="botpane-job-${id}"] .ui-open`));
const nineSignsIn = async page => {
  await page.evaluate(() => { window.nineSignsIn(); window.dispatchEvent(new Event('focus')); });
  await page.waitForTimeout(900);
};
const SB_CHANNELS = click('sb-part-channels');
const SB_SURFACE = 'Settings › Slack Bridge';
// v0.8.8 (`&delegation=`).
const DG_SURFACE = 'Settings › Delegation';
const DG = [settings('delegation'), waitFor('delegation-agent-ag-atlas')];
const DG_ROUTES = [...DG, scrollTo('delegation-routes'), waitFor('delegation-route-open-ag-atlas')];
const DG_DIALOG = [...DG, click('delegation-open-ag-atlas'), waitFor('delegation-dialog')];
const DG_SAVE = [...DG_DIALOG, fill('delegation-weight', '3'), click('delegation-save'), pause(300)];
const toEnd = selector => page => page.locator(selector).first().evaluate(box => { box.scrollTop = box.scrollHeight; });
const sbConnect = [SB, SB_PAGE, SB_BOTS, click('sb-bot-connect-bot-03'), click('sb-connect-next'), fill('sb-connect-bot-token', 'xoxb-EXAMPLE-0000-0000'), fill('sb-connect-app-token', 'xapp-EXAMPLE-0000-0000')];
// v0.8.2 WS-6a: theme skins (acceptance/skins-seed.ts). `&glass=mac` plays the
// macOS app, so Settings › Appearance shows the translucency controls.
const MAC = '&glass=mac';
const APPEARANCE = settings('appearance');
const APR_SURFACE = 'Settings › Appearance';
/** The user's own themes, with one of them in use (skins-seed.ts). */
const OWN = '&saved=5&savedtheme=1';
/** A menu by the keyboard, so that no pointer is in the picture. */
const themeMenu = async page => {
  await page.focus('[data-testid="theme-menu-saved-seed1"]');
  // The focus may scroll the page, which closes an open menu.
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  await page.keyboard.press('Enter');
  await page.waitForSelector('[data-testid="context-menu"]');
};
/** The gear's row for quick first replies in the middle, with what belongs to it. */
const showFirstReply = async page => { await page.locator('[data-testid="gear-first-reply"]').evaluate(row => row.scrollIntoView({ block: 'center' })); };
const sbDirty = [SB, SB_PAGE, fill('sb-reaction-thinking-input', 'hourglass_flowing_sand'), click('sb-reaction-done-switch'),
  SB_CHANNELS, click('sb-relay-open'), click('sb-relay-pick-ch-standup'), fill('sb-relay-slack-id', 'C0EXAMPLE03'), click('sb-relay-add')];
// v0.8.2 WS-5c: the grouped #Build with an empty composer (harness `&draft=0`).
const IM_COMPOSE = `${IM_GROUPED}&draft=0`;
/** #Build is in Slack, too; `refuses` is what Slack doesn't take (channel-slack-seed.ts). */
const CH_SLACK = refuses => `${IM_COMPOSE}&groups=1&members=managed&slack=connected&slackmanage=complete&slackchannel=${refuses}`;
const details = async page => { await click('head-title-menu')(page); await click('head-menu-details')(page); await waitFor('conversation-info-pane')(page); };
const gear = click('bot-side-tab-settings');

// v0.8.2 WS-4c: walks in the Launch tab's editor (launch-seed.ts answers its routes).
const previewReady = waitFor('[data-testid="agent-preview-card"][data-state="ready"]');
const envRow = name => `[data-testid="agent-env-row"][data-key="${name}"]`;
const launchDirty = [
  settings('agents'), click('agent-row-ag-claude'), previewReady,
  click('agent-args-text-toggle'), click('agent-args-text'), key('Meta+a'), type('--append-system-prompt "Answer briefly." --max-turns 60 --debug'), click('agent-args-text-toggle'),
  click(`${envRow('LOG_LEVEL')} [data-testid="agent-env-value"]`), key('Meta+a'), type('debug'),
  click('agent-env-add'), type('PROXY_REGION'), key('Tab'), type('eu-west'), pause(500),
];

const BOTS = 'Bots & Sessions sidebar, bot page, Task drawer';

// v0.8.3 WS-3: menubar scenes. `&menubar=<seed>` picks a fake bridge
// (acceptance/menubar-seed.ts); 392 x 640 is the Desktop panel window.
const MB = { page: 'menubar.html', steps: [], viewport: { width: 392, height: 640 }, ready: '.mb-panel', shot: '.mb-panel', surface: 'Menu-bar app' };
const MENUBAR_SCENES = [
  { ...MB, id: 'menubar-normal', query: '&menubar=normal', note: 'WS-3: active tokens first, cache reads secondary, per-agent list, Official Quota fresh.' },
  { ...MB, id: 'menubar-mixed', query: '&menubar=mixed', note: 'WS-3: mixed providers with null cache detail (not reported), third-party monogram, unknown agent; Rolling 7d with Today beside it.' },
  { ...MB, id: 'menubar-mixed-all', query: '&menubar=mixed', steps: [text('Show all 7')], note: 'WS-3: the full per-agent list.' },
  { ...MB, id: 'menubar-quota-states', query: '&menubar=quota-states', note: 'WS-3: Official Quota fresh / stale / unknown / error; never unlimited.' },
  { ...MB, id: 'menubar-quota-states-end', query: '&menubar=quota-states', steps: [scrollTo('[data-quota-row="acct-grok"]')], note: 'WS-3: the rest of the quota states (scrolled to the end).' },
  { ...MB, id: 'menubar-refresh', query: '&menubar=refresh', steps: [click('[aria-label="Refresh ChatGPT Plus"]'), scrollTo('[data-quota-row="acct-kimi"]'), pause(200)], note: 'WS-3: an explicit refresh in flight (disabled, Refreshing…) and a Host-side check.' },
  { ...MB, id: 'menubar-v1', query: '&menubar=v1', note: 'WS-3: a pre-0.8.3 bridge (no getSnapshotV2): v1 totals in the same view, quota read-only, no Todo.' },
  { ...MB, id: 'menubar-detail', query: '&menubar=normal', steps: [click('[data-testid="mb-range-total"]')], note: 'WS-3: token details by agent and model in active tokens.' },
  { ...MB, id: 'menubar-settings', query: '&menubar=normal', keepMouse: true, steps: [click('[aria-label="Settings"]')], note: 'WS-3: the settings menu without the Todo count toggle.' },
  // WS-3b: the owner's live panel shapes (fictional labels), the warning
  // palette and a translucent frame.
  { ...MB, id: 'menubar-empty', query: '&menubar=empty', note: 'WS-3b: an empty range is one line where its numbers would be.' },
  { ...MB, id: 'menubar-live', query: '&menubar=live', note: 'WS-3b: four windows incl. Monthly; four long labels split into name + duration tag; quiet healthy rows.' },
  { ...MB, id: 'menubar-live-end', query: '&menubar=live', steps: [scrollTo('[aria-label="Accounts without quota data"]')], note: 'WS-3b: a single-window account and one compact footer for sign-in required / not supported.' },
  { ...MB, id: 'menubar-near-limit', query: '&menubar=near-limit', steps: [scrollTo('[data-quota-row="acct-claude"]')], note: 'WS-3b: one neutral bar fill; amber from 80% used, red from 95%.' },
  { ...MB, id: 'menubar-near-limit-end', query: '&menubar=near-limit', steps: [scrollTo('[aria-label="Accounts without quota data"]')], note: 'WS-3b: Stale and Error keep their coloured pills.' },
  { ...MB, id: 'menubar-glass', query: '&menubar=live&glass=on', note: 'WS-3b: translucent frame over a stand-in for the native material; the list itself is opaque (v0.8.5).' },
  // v0.8.5: the panel under the Slack themes and the custom theme.
  { ...MB, id: 'menubar-slack', query: '&menubar=live&engine=slack-aubergine', note: 'v0.8.5: a Slack theme: its window under the rail scrim, the list on the content surface, no outline.' },
  { ...MB, id: 'menubar-slack-solid', query: '&menubar=live&engine=slack-jade&gradient=off', note: 'v0.8.5: the window gradient off: the solid window under the measured surface.' },
  { ...MB, id: 'menubar-custom', query: '&menubar=live&engine=custom', note: 'v0.8.5: the custom theme.' },
  // v0.8.5: what it says when there is little or nothing to say.
  { ...MB, id: 'menubar-loading', query: '&menubar=normal&state=loading', note: 'Nothing has answered yet.' },
  { ...MB, id: 'menubar-offline', query: '&menubar=normal&state=offline', note: 'No connection from the start: no numbers, and it says so.' },
  { ...MB, id: 'menubar-lost', query: '&menubar=mixed&state=lost', steps: [waitFor('mb-disconnected')], note: 'The connection is gone: the last known numbers stay.' },
  { ...MB, id: 'menubar-models', query: '&menubar=normal&state=models', steps: [click('[data-testid="mb-range-total"]')], note: 'Token details with models.' },
  { ...MB, id: 'menubar-confirm', query: '&menubar=normal', steps: [click('[aria-label="Settings"]'), text('Clear token stats…')], note: 'The question before the numbers are cleared; its veil ends with the panel.' },
];

export const SCENES = [
  // Shell and global surfaces
  { id: 'shell-im', surface: 'Shell: top bar, scope switch, sidebar, tabs', query: IM, steps: [] },
  { id: 'shell-session-tabs', surface: 'Shell: top bar, scope switch, sidebar, tabs', query: '&panels=1', steps: [cartSession] },
  { id: 'avatar-popover', surface: 'Avatar popover', query: '', keepMouse: true, steps: [click('topbar-avatar')] },
  { id: 'command-palette', surface: 'Command palette ⌘K', query: '&im=rich', keepMouse: true, steps: [palette] },
  { id: 'empty-main', surface: 'Empty main ("No open tabs")', query: '', steps: [scope('bots')] },
  { id: 'toast', surface: 'Toasts', query: `${IM}&toast=1`, steps: [channel('build'), waitFor('.ui-toast-message')] },

  // IM
  { id: 'im-channel', surface: 'IM sidebar, DM, channel, thread pane', query: IM, steps: [channel('build')], mockup: 'im#default' },
  { id: 'im-dm', surface: 'IM sidebar, DM, channel, thread pane', query: IM, steps: [channel('inbox-dm')] },
  // v0.8.6: where an answer stands, at its message, and quick first replies (acceptance/answers-seed.ts).
  ...['plain', 'all', 'answered', 'working', 'posting', 'waiting', 'paused', 'quota', 'failed', 'expired', 'cancelled'].map(state => (
    { id: `answer-${state}`, surface: 'IM sidebar, DM, channel, thread pane', query: `&answers=${state}`, steps: [channel('inbox-dm'), pause(300)] })),
  { id: 'answer-first-reply', surface: 'IM sidebar, DM, channel, thread pane', query: '&answers=firstReply', steps: [channel('inbox-dm'), pause(300)] },
  { id: 'answer-retry', surface: 'IM sidebar, DM, channel, thread pane', query: '&answers=failed', steps: [channel('inbox-dm'), click('delivery-retry-ask-failed-inbox'), pause(500)] },
  { id: 'answer-retry-done', surface: 'IM sidebar, DM, channel, thread pane', query: '&answers=failed', steps: [channel('inbox-dm'), click('delivery-retry-ask-failed-inbox'), pause(4000)] },
  ...['off', 'on', 'nothere'].map(choice => (
    { id: `chat-first-reply-${choice}`, surface: 'Settings › Chat', query: `&firstreply=${choice}`, steps: [settings('chat'), pause(300)] })),
  ...['off', 'on', 'strict', 'model', 'best', 'agy', 'family', 'nothinking', 'inmodel', 'kimi', 'kimioff', 'nottold', 'unsupported', 'agentoff', 'paused', 'mismatch', 'invalid', 'unverified', 'ineligible', 'nothere'].map(choice => (
    { id: `gear-first-reply-${choice}`, surface: 'Bots & Sessions sidebar, bot page, Task drawer', query: `&botcfg=1&firstreply=${choice}`,
      steps: [botPage, click('bot-side-tab-settings'), waitFor('gear-first-reply'), showFirstReply, pause(300)] })),
  { id: 'gear-first-reply-choices', surface: 'Bots & Sessions sidebar, bot page, Task drawer', query: '&botcfg=1&firstreply=strict',
    steps: [botPage, click('bot-side-tab-settings'), waitFor('gear-first-reply'), showFirstReply, click('gear-first-reply-select'), pause(300)], note: 'The way back to the default is there with a choice of its own too.' },
  // v0.8.7: the lists of the first reply's own model and thinking.
  ...[['model', 'effort'], ['best', 'model'], ['family', 'effort'], ['kimioff', 'effort']].map(([choice, list]) => (
    { id: `gear-first-reply-${choice}-list`, surface: 'Bots & Sessions sidebar, bot page, Task drawer', query: `&botcfg=1&firstreply=${choice}`,
      steps: [botPage, click('bot-side-tab-settings'), waitFor('gear-first-reply'), showFirstReply, click(`gear-first-reply-${list}`), pause(300)] })),
  { id: 'im-thread', surface: 'IM sidebar, DM, channel, thread pane', query: IM_GROUPED, steps: [channel('build'), click('thread-link-question'), waitFor('thread-pane')], mockup: 'im#thread', note: 'WS-5b: "Thread in #Build" head with Following, the parent, one "3 replies" label, grouped replies.' },
  { id: 'im-timeline', surface: 'IM sidebar, DM, channel, thread pane', query: IM_GROUPED, steps: [channel('build')], mockup: 'im#default', note: 'WS-5b: 5-minute grouping, date chip, saved rows, the one-line thread summary, "New" on the right, the labelled head.' },
  { id: 'im-unreads', surface: 'IM sidebar, DM, channel, thread pane', query: IM, steps: [channel('build'), key('ControlOrMeta+Shift+a'), click('section-dms-toggle')], mockup: 'im#unreads', note: 'WS-5a: the Unreads view (⌘⇧A; WS-7 removed the on-screen toggle) with Direct messages collapsed.' },
  { id: 'im-sidebar-default', surface: 'IM sidebar, DM, channel, thread pane', query: IM, steps: [channel('build')], mockup: 'im#default', note: 'WS-5a: the quiet sidebar (All view) with Build open.' },
  { id: 'im-sidebar-unread', surface: 'IM sidebar, DM, channel, thread pane', query: IM, steps: [], mockup: 'im#default', note: 'WS-5a: nothing open; unread rows are semibold with neutral counts.' },
  { id: 'im-sidebar-mention', surface: 'IM sidebar, DM, channel, thread pane', query: IM, steps: [channel('inbox-dm')], mockup: 'im#default', note: 'WS-5a: Inbox open; Build has a mention, Needs you, unread and a draft; only the @ pill shows.' },
  { id: 'im-sidebar-collapsed', surface: 'IM sidebar, DM, channel, thread pane', query: IM, steps: [channel('build'), click('section-dms-toggle')], mockup: 'im#unreads', note: 'WS-5a: Direct messages collapsed in the All view; the mockup draws a collapsed section only inside the Unreads view, so compare its header and "N more" line.' },
  { id: 'im-composing', surface: 'IM sidebar, DM, channel, thread pane', query: IM, keepMouse: true, steps: [channel('build'), click('main-composer-format'), composer, type(' today?')], mockup: 'im#composing' },
  { id: 'im-failed', surface: 'IM sidebar, DM, channel, thread pane', query: `${IM}&fail=1`, steps: [channel('build'), composer, key('Enter'), pause(800)], mockup: 'im#failed' },
  { id: 'im-composer-idle', surface: 'IM sidebar, DM, channel, thread pane', query: IM_COMPOSE, steps: [channel('build')], mockup: 'im#default', note: 'WS-5c: the one composer at rest: + · emoji · @ · Aa on the left, translate and a neutral Send on the right.' },
  { id: 'im-composer-typing', surface: 'IM sidebar, DM, channel, thread pane', query: IM_COMPOSE, keepMouse: true, steps: [channel('build'), composer, click('main-composer-format'), type('Ship at 18:00 and post the release notes in #release')], mockup: 'im#composing', note: 'WS-5c: typing with Aa on: the format bar above the input (inset line), Send in accent.' },
  { id: 'im-composer-toolbar', surface: 'IM sidebar, DM, channel, thread pane', query: IM_COMPOSE, keepMouse: true, steps: [channel('build'), composer, type('Ship at 18:00 and post the release notes'), key('Shift+Home')], mockup: 'im#composing', note: 'WS-5c: a selection shows the format bar (Aa stays off).' },
  { id: 'im-composer-failed', surface: 'IM sidebar, DM, channel, thread pane', query: `${IM_COMPOSE}&fail=hang`, steps: [channel('build'), composer, type('Great, ship it at 18:00.'), key('Enter'), waitFor('[data-outbox="failed"]'), type('And post the notes in #release.'), key('Enter'), waitFor('[data-outbox="sending"]'), pause(300)], mockup: 'im#failed', note: 'WS-5c: a failed send with Not sent · Retry · Edit · Delete, then one still sending (60 %, clock).' },
  { id: 'im-composer-deleted', surface: 'Toasts', query: `${IM_COMPOSE}&fail=hang`, steps: [channel('build'), composer, type('Great, ship it at 18:00.'), key('Enter'), waitFor('[data-outbox="failed"]'), clickFirst('[data-testid^="outbox-delete-"]'), waitFor('im-toast')], mockup: 'im#failed', note: 'WS-5c: Delete on a failed send: the pane toast "Message deleted · Undo" above the composer.' },
  { id: 'im-composer-edit', surface: 'IM sidebar, DM, channel, thread pane', query: IM_COMPOSE, keepMouse: true, steps: [channel('build'), hover('[data-testid="post-question"]'), click('act-more-question'), click('act-edit-question'), waitFor('edit-box-question-input')], mockup: 'im#composing', note: 'WS-5c: inline edit is the same composer card in the row ("Esc to cancel · ⌘↵ to save"). The mockup has no edit state: compare the card.' },
  // v0.8.4 WS-B1: @mentions. The composer highlights the picked @Name in the
  // words (no "@Review ×" chip by the @ button); sent messages draw pills.
  { id: 'b1-mention-composer', surface: 'IM sidebar, DM, channel, thread pane', query: `${IM_COMPOSE}&mentions=1&groups=1`, keepMouse: true,
    steps: [channel('build'), composer, click('mention-open'), click('mention-option-review'), type('can you pin the Windows runner? '), click('mention-open'), click('mention-option-inbox'), type('please rebuild the cache'), pause(300)],
    note: 'WS-B1: picked @Review and @Inbox highlighted in the words; no chips beside @.' },
  { id: 'b1-mention-sent', surface: 'IM sidebar, DM, channel, thread pane', query: `${IM_COMPOSE}&mentions=1&groups=1`, steps: [channel('build')],
    note: 'WS-B1: @Review, @inbox (handle) and @Inbox as pills, @You stronger, `@Inbox` in code stays code.' },
  // v0.8.4 WS-B2: one Members pill, the Members and Search panels, the jump flash, and pills in Followed / Saved.
  { id: 'b2-members', surface: 'IM sidebar, DM, channel, thread pane', query: `${IM_COMPOSE}&mentions=1&groups=1&b2=1`,
    steps: [channel('build'), click('members-toggle'), waitFor('members-add'), pause(300)],
    note: 'WS-B2: the one Members pill (avatar stack + count) and the Members drawer: find box, roles, remote and Slack labels, Add member.' },
  { id: 'b2-search', surface: 'IM sidebar, DM, channel, thread pane', query: `${IM_COMPOSE}&history=full`,
    steps: [channel('build'), click('head-search'), type('runner'), waitFor('[data-testid^="search-result-"]'), pause(300)],
    note: 'v0.8.4: Search in this conversation with words: the five tabs with what each has, the sender, and Search everywhere.' },
  { id: 'im-search-files', surface: 'IM sidebar, DM, channel, thread pane', query: `${IM_COMPOSE}&history=full`,
    steps: [channel('build'), click('head-search'), click('search-tab-files'), waitFor('[data-testid^="history-file-"]'), pause(300)],
    note: 'v0.8.4: the files of this conversation by month, with nothing typed.' },
  { id: 'im-search-links', surface: 'IM sidebar, DM, channel, thread pane', query: `${IM_COMPOSE}&history=full`,
    steps: [channel('build'), click('head-search'), click('search-tab-links'), waitFor('[data-testid^="history-link-"]'), pause(300)],
    note: 'v0.8.4: its links, each address once, by title where a message gives one.' },
  { id: 'im-search-images', surface: 'IM sidebar, DM, channel, thread pane', query: `${IM_COMPOSE}&history=full`,
    steps: [channel('build'), click('head-search'), click('search-tab-images'), waitFor('[data-testid^="history-image-"]'), pause(300)],
    note: 'v0.8.4: its images as a grid; one of them is gone.' },
  { id: 'im-search-viewer', surface: 'IM sidebar, DM, channel, thread pane', query: `${IM_COMPOSE}&history=full`,
    steps: [channel('build'), click('head-search'), click('search-tab-images'), waitFor('[data-testid^="history-image-"]'), clickFirst('[data-testid^="history-image-"]'), pause(300)],
    note: 'v0.8.4: one of them in the viewer, with the images before and after it.' },
  { id: 'command-palette-messages', surface: 'Command palette ⌘K', query: `${IM_COMPOSE}&history=full`,
    steps: [channel('build'), palette, type('runner'), click('pal-im-all'), pause(400)],
    note: 'v0.8.4: Cmd+K with the messages of all conversations.' },
  { id: 'b2-jump-thread', surface: 'IM sidebar, DM, channel, thread pane', query: `${IM_COMPOSE}&mentions=1&groups=1&history=full`,
    steps: [channel('build'), click('head-search'), type('took'), click('search-result-g-thread-cont'), waitFor('[data-testid="thread-pane"] [data-focused="true"]'), pause(150)],
    note: 'WS-B2: a search result inside a thread opens the thread at the reply, which flashes (static under reduced motion).' },
  { id: 'b2-followed', surface: 'IM sidebar, DM, channel, thread pane', query: `${IM_COMPOSE}&mentions=1&groups=1&b2=1`,
    steps: [imUtility('threads'), waitFor('[data-testid="followed-build-question"]'), pause(500)],
    note: 'WS-B2: @mention pills in Followed threads (root, replies, latest reply).' },
  { id: 'b2-saved', surface: 'IM sidebar, DM, channel, thread pane', query: `${IM_COMPOSE}&mentions=1&groups=1&b2=1`,
    steps: [imUtility('later'), waitFor('[data-testid="later-body-later-build-question"]'), pause(300)],
    note: 'WS-B2: @mention pills in Saved; `@Inbox/windows-2025` in code stays code.' },
  { id: 'im-hover-bar', surface: 'IM hover bar + emoji picker', query: IM_GROUPED, keepMouse: true, steps: [channel('build'), hover('[data-testid="post-g-review"]')], mockup: 'im#hover', note: 'WS-5b: 👍 ✅ 👀 | add reaction, reply in thread, ⋯ More over the row\'s top edge.' },
  { id: 'im-hover-more', surface: 'IM hover bar + emoji picker', query: IM_GROUPED, keepMouse: true, steps: [channel('build'), hover('[data-testid="post-g-review"]'), click('act-more-g-review')], mockup: 'im#more', note: 'WS-5b: the More menu open (bot message: no Edit or Delete).' },
  { id: 'im-hover-more-own', surface: 'IM hover bar + emoji picker', query: IM_GROUPED, keepMouse: true, steps: [channel('build'), hover('[data-testid="post-question"]'), click('act-more-question')], mockup: 'im#more', note: 'WS-5b: the More menu on your own message: Edit, then Delete… after an inset separator.' },
  { id: 'im-emoji-picker', surface: 'IM hover bar + emoji picker', query: IM, keepMouse: true, steps: [channel('build'), hoverMessage('build'), click('react-question')] },
  { id: 'im-later', surface: 'IM Later, Drafts, Home, Threads view', query: IM, steps: [imUtility('later')] },
  { id: 'im-drafts', surface: 'IM Later, Drafts, Home, Threads view', query: IM, steps: [imUtility('drafts')] },
  { id: 'im-threads', surface: 'IM Later, Drafts, Home, Threads view', query: IM, steps: [imUtility('threads')] },
  { id: 'im-forward', surface: 'IM forward dialog', query: IM, keepMouse: true, steps: [channel('build'), hoverMessage('build'), click('act-more-question'), click('act-forward-question')] },
  // v0.8.6: a channel that is in Slack, too, and who is in it.
  { id: 'channel-details', surface: 'IM sidebar, DM, channel, thread pane', query: CH_SLACK('1'), steps: [channel('build'), details, pause(300)], note: 'v0.8.6: rename, topic, archive, leave and delete, with what Slack makes of it.' },
  { id: 'channel-details-saved', surface: 'IM sidebar, DM, channel, thread pane', query: CH_SLACK('1'), steps: [channel('build'), details, fill('channel-name-input', 'build-and-release'), click('channel-info-save'), waitFor('[data-testid="channel-info-said"]:has-text("Saved.")'), pause(300)], note: 'v0.8.6: renamed.' },
  { id: 'channel-details-refused', surface: 'IM sidebar, DM, channel, thread pane', query: CH_SLACK('rename'), steps: [channel('build'), details, fill('channel-name-input', 'build-and-release'), click('channel-info-save'), waitFor('channel-slack-trouble')], note: 'v0.8.6: renamed in Gian; Slack lacks a permission for it.' },
  { id: 'channel-details-forbidden', surface: 'IM sidebar, DM, channel, thread pane', query: CH_SLACK('forbidden'), steps: [channel('build'), details, fill('channel-name-input', 'build-and-release'), click('channel-info-save'), waitFor('channel-info-error')], note: 'v0.8.6: only the owner or an admin may.' },
  { id: 'channel-details-old', surface: 'IM sidebar, DM, channel, thread pane', query: `${IM_COMPOSE}&groups=1&members=managed&slack=connected&slackchannel=1`, steps: [channel('build'), details, pause(300)], note: 'v0.8.6: an older Host: nothing about Slack, no Delete.' },
  { id: 'channel-delete', surface: 'IM sidebar, DM, channel, thread pane', query: CH_SLACK('1'), steps: [channel('build'), details, click('channel-info-delete'), waitFor('channel-delete-dialog')], note: 'v0.8.6: the box starts empty.' },
  { id: 'channel-delete-ticked', surface: 'IM sidebar, DM, channel, thread pane', query: CH_SLACK('1'), steps: [channel('build'), details, click('channel-info-delete'), click('channel-delete-archive-slack')], note: 'v0.8.6: the button says that Slack changes, too.' },
  { id: 'channel-deleted', surface: 'Toasts', query: CH_SLACK('1'), steps: [channel('build'), details, click('channel-info-delete'), click('channel-delete-archive-slack'), click('channel-delete-confirm'), pause(500)], note: 'v0.8.6: gone here, archived in Slack.' },
  { id: 'channel-deleted-refused', surface: 'Toasts', query: CH_SLACK('delete'), steps: [channel('build'), details, click('channel-info-delete'), click('channel-delete-archive-slack'), click('channel-delete-confirm'), pause(500)], note: 'v0.8.6: gone here, and Slack refused to archive it.' },
  { id: 'channel-archived', surface: 'Toasts', query: CH_SLACK('1'), steps: [channel('build'), details, click('channel-info-archive'), pause(500)], note: 'v0.8.6: archived; its tab closes, Restore brings it back.' },
  { id: 'channel-archived-refused', surface: 'Toasts', query: CH_SLACK('archive'), steps: [channel('build'), details, click('channel-info-archive'), waitFor('.ui-toast:has-text("still open in Slack")')], note: 'v0.8.6: archived in Gian; Slack refused.' },
  { id: 'channel-left-refused', surface: 'Toasts', query: CH_SLACK('leave'), steps: [channel('build'), details, click('channel-info-leave'), pause(500)], note: 'v0.8.6: left in Gian, not in Slack.' },
  { id: 'channel-browse-archived', surface: 'IM sidebar, DM, channel, thread pane', query: CH_SLACK('1'), steps: [scope('im'), click('channel-create-row'), waitFor('channel-browser-archived')], note: 'v0.8.6: archived channels under the ones to join.' },
  { id: 'channel-browse-archive-failed', surface: 'IM sidebar, DM, channel, thread pane', query: CH_SLACK('noarchive'), steps: [scope('im'), click('channel-create-row'), waitFor('channel-browser-results'), pause(400)], note: 'v0.8.6: the archived ones can’t be listed.' },
  { id: 'channel-joined-refused', surface: 'Toasts', query: CH_SLACK('join'), steps: [scope('im'), click('channel-create-row'), click('[data-testid="channel-browser-results"] button:has-text("What ships")'), pause(500)], note: 'v0.8.6: joined in Gian; in Slack somebody has to invite you.' },
  { id: 'members-slack-picker', surface: 'IM sidebar, DM, channel, thread pane', query: CH_SLACK('1'), steps: [channel('build'), click('members-toggle'), click('members-add'), pause(300)], note: 'v0.8.6: people and bots from Slack.' },
  { id: 'members-slack-added', surface: 'IM sidebar, DM, channel, thread pane', query: CH_SLACK('1'), steps: [channel('build'), click('members-toggle'), click('members-add'), click('member-pick-slack_U0EXAMPLE12'), click('members-pick-submit'), pause(400)], note: 'v0.8.6: added.' },
  { id: 'members-slack-refused', surface: 'IM sidebar, DM, channel, thread pane', query: CH_SLACK('invite'), steps: [channel('build'), click('members-toggle'), click('members-add'), click('member-pick-slack_U0EXAMPLE12'), click('members-pick-submit'), waitFor('members-slack-trouble')], note: 'v0.8.6: added in Gian; Slack refused the invitation.' },
  { id: 'im-start-dm', surface: 'Start DM dialog', query: IM, keepMouse: true, steps: [click('bot-add')] },
  { id: 'im-unavailable', surface: 'IM unavailable', host: 'today', query: '', steps: [] },

  // Bots & Sessions
  { id: 'bots-sidebar', surface: 'Bots & Sessions sidebar, bot page, Task drawer', query: '&sidebar=busy', steps: [scope('bots')] },
  { id: 'bot-page', surface: 'Bots & Sessions sidebar, bot page, Task drawer', query: '', steps: [botPage], note: 'The Task drawer is the right pane of the bot page.' },
  { id: 'bot-page-menu', surface: 'Bots & Sessions sidebar, bot page, Task drawer', query: '', keepMouse: true, steps: [botPage, click('bot-title-menu')] },
  { id: 'session-view', surface: 'Session view + composer', query: '&panels=1', steps: [cartSession] },
  // v0.8.2 WS-6b: Bots & Sessions chrome (`mock08` names the 0.8.0 mock 4 / 4c shot the WS-6b compare sheets use).
  { id: 'ws6b-bot-page-wide', surface: BOTS, query: '&bots6=work', steps: [botPage, waitFor('botpane-job-j-ship')], mock08: '4-bots-sessions-workbench', note: 'G-05 labelled head tabs; B-01 drawer with work.' },
  { id: 'ws6b-bot-page-narrow', surface: BOTS, query: '&bots6=work&botpane=600', keepMouse: true, steps: [botPage, waitFor('botpane-job-j-ship'), hover('[data-testid="bot-side-tab-plugin"]')], mock08: '4-bots-sessions-workbench', note: 'G-05 icons with a tooltip when the main column is narrow.' },
  { id: 'ws6b-bots-filters', surface: BOTS, query: '&sidebar=busy', steps: [scope('bots')], mock08: '4-bots-sessions-workbench', note: 'G-06 one-row filters at the default sidebar width.' },
  { id: 'ws6b-bots-filters-narrow', surface: BOTS, query: '&sidebar=busy&sidebarw=224', steps: [scope('bots')], mock08: '4-bots-sessions-workbench', note: 'G-06 at the narrowest sidebar: Running and Unread fold into More.' },
  { id: 'ws6b-drawer-work', surface: BOTS, query: '&bots6=work', steps: [botPage, waitFor('botpane-job-j-ship'), click('[data-testid^="botpane-completed-"] > .ui-open')], mock08: '4-bots-sessions-workbench', note: 'B-01 Task drawer: needs you, in progress, completed.' },
  { id: 'ws6b-drawer-empty', surface: BOTS, query: '&bots6=empty', steps: [botPage, waitFor('botpane-empty')], mock08: '4-bots-sessions-workbench', note: 'B-01 designed empty state.' },
  { id: 'ws6b-worker-rows', surface: BOTS, query: '&bots6=work', steps: [botPage, click('bots8-bot:inbox:fold')], mock08: '4-bots-sessions-workbench', note: 'B-02 Worker rows: dot + tooltip, a chip only for Needs you / Failed.' },
  { id: 'ws6b-session-composer', surface: 'Session view + composer', query: '&panels=1', steps: [cartSession], mock08: '4c-standalone-session', note: 'B-03 bordered option chips with carets.' },
  { id: 'ws6b-worker-readonly', surface: BOTS, query: '&bots6=work', steps: [botPage, click('[data-testid="botpane-worker-w-checkout"] > .ui-open'), waitFor('worker-readonly')], mock08: '4-bots-sessions-workbench--worker', note: 'B-03 read-only Worker composer: chips without carets, nothing acts.' },
  { id: 'ws6b-bots-loading', surface: BOTS, query: '&bots6=loading', steps: [botPage, waitFor('botpane-skeleton')], mock08: '4-bots-sessions-workbench', note: 'B-04 skeleton rows in the main pane and the drawer.' },
  // v0.8.5: a bot's tabs in its right pane, and what is pinned as a tab beside a conversation, with something of everything in them.
  { id: 's6-threads-question', surface: 'IM sidebar, DM, channel, thread pane', query: `${IM_COMPOSE}&mentions=1&groups=1&b2=1&decision=1`,
    steps: [imUtility('threads'), waitFor('[data-testid="followed-build-question"] .cv-decision'), pause(500)], note: 'A question on Threads has its buttons there.' },
  { id: 's6-channel-tasks', surface: 'IM sidebar, DM, channel, thread pane', query: IM_COMPOSE, steps: [click('channel:build'), pause(300), click('head-workers'), waitFor('status-tasks'), pause(300)] },
  { id: 's6-bot-tasks', surface: BOTS, query: '&bots6=full', steps: [botPage, waitFor('botpane-job-j-ship')], note: 'What waits, what runs, what comes, what is done: one list.' },
  { id: 's9-bot-sessions', surface: BOTS, query: '&bots6=sessions', steps: [botPage, click('bot-side-tab-sessions'), waitFor('bot-sessions-workers')], note: 'Every session of a bot: its own, its Workers, archived ones, earlier chats.' },
  { id: 's10-dm', surface: 'IM sidebar, DM, channel, thread pane', query: `${IM}&bots6=work`, steps: [channel('inbox-dm'), click('head-face'), waitFor('bot-profile-inbox')], note: 'A DM is a chat: Messages and Threads, and "Open in Bot" for the rest.' },
  { id: 's10-dm-worker', surface: 'IM sidebar, DM, channel, thread pane', query: `${IM}&bots6=work`, steps: [channel('inbox-dm'), click('head-workers'), waitFor('tasks-pane')], note: 'The Workers of a conversation, beside the messages.' },
  // v0.8.8: a Host that counts what Workers do on a task (`&botwork=`, bot-work-seed.ts).
  { id: 'bot-work', surface: BOTS, query: '&bots6=empty&botwork=all', steps: [botPage, waitFor('botpane-tidy'), ...WORKERS], note: 'v0.8.8: who works on a task, what nobody has worked on, a Worker that waits and one that is silent.' },
  { id: 'bot-work-clear', surface: BOTS, query: '&bots6=empty&botwork=clear', steps: [botPage, waitFor('botpane-job-none')], note: 'v0.8.8: a day like most, with nothing to tidy up.' },
  { id: 'bot-work-old', surface: BOTS, query: '&bots6=empty&botwork=old', steps: [botPage, waitFor('botpane-job-run'), ...WORKERS], note: 'The same work on a Host before v0.8.8: as it was.' },
  { id: 'bot-work-many', surface: BOTS, query: '&bots6=empty&botwork=many', steps: [botPage, waitFor('botpane-tidy')], note: 'v0.8.8: 300 more tasks.' },
  { id: 'bot-work-unread', surface: BOTS, query: '&bots6=empty&botwork=unread', steps: [botPage, waitFor('botpane-work-unread')], note: 'v0.8.8: the Host can’t say it, so the page doesn’t either.' },
  { id: 'bot-work-tidy', surface: BOTS, query: '&bots6=empty&botwork=all', steps: [botPage, click('botpane-tidy-open'), waitFor('botpane-tidy-dialog')], note: 'v0.8.8: the tasks it would cancel, by name.' },
  { id: 'bot-work-left', surface: BOTS, query: '&bots6=empty&botwork=refused', steps: [botPage, click('botpane-tidy-open'), click('botpane-tidy-do'), waitFor('botpane-tidy-left')], note: 'v0.8.8: what stayed, and why.' },
  { id: 'bot-work-deadlines', surface: BOTS, query: '&bots6=empty&botwork=all', steps: [botPage, click('botpane-earlier-open'), scrollTo('botpane-earlier')], note: 'v0.8.8: what comes, and what a connector took back.' },
  { id: 's6-bot-plugins', surface: BOTS, query: '&bots6=full', steps: [botPage, click('bot-side-tab-plugin'), waitFor('botpane-automations')] },
  { id: 's6-bot-memory', surface: BOTS, query: '&bots6=full', steps: [botPage, click('bot-side-tab-memory'), waitFor('memory-core')] },
  { id: 'bot-facts', surface: BOTS, query: '&bots6=full&facts=1', steps: [botPage, click('bot-side-tab-memory'), click('bot-fact-open-c3'), waitFor('bot-fact-forget-c3')], note: 'v0.8.8: what the bot keeps as single facts, over its files.' },
  { id: 's6-session-status', surface: 'Session view + composer', query: '&bots6=full', steps: [cartSession, click('session-side-tab-status'), waitFor('cs-changes')] },
  { id: 's6-session-summary', surface: 'Session view + composer', query: '&bots6=full', steps: [cartSession, pinSummary, waitFor('chat-status-panel'), pause(300)] },
  { id: 'ws6b-getting-started', surface: 'Getting Started guide', query: '&agents=seed&guide=1', steps: [scope('bots'), pause(800)], note: 'G-14 on the shared primitives; no 0.8.0 mock (before / after only).' },
  // v0.8.6: a bot with an app of its own in Slack.
  { id: 'bot-slack', surface: BOTS, query: '&slack=connected&slackmanage=complete&slackchannel=1', steps: [botPage, gear, waitFor('gear-slack')], note: 'v0.8.6: what people in Slack read about it, apart from its instructions.' },
  { id: 'bot-slack-sent', surface: BOTS, query: '&slack=connected&slackmanage=complete&slackchannel=1', steps: [botPage, gear, fill('gear-slack-description', 'Sorts what comes in and answers what it can.'), click('gear-slack-save'), waitFor('[data-testid="gear-slack-said"]:has-text("Saved.")')], note: 'v0.8.6: sent.' },
  { id: 'bot-slack-long', surface: BOTS, query: '&slack=connected&slackmanage=complete&slackchannel=1', steps: [botPage, gear, fill('gear-slack-description', 'Sorts what comes in and answers what it can. '.repeat(4).trim())], note: 'v0.8.6: Slack takes 140 characters.' },
  { id: 'bot-slack-refused', surface: BOTS, query: '&slack=connected&slackmanage=complete&slackchannel=profile', steps: [botPage, gear, fill('gear-slack-description', 'Sorts what comes in and answers what it can.'), click('gear-slack-save'), waitFor('gear-slack-trouble')], note: 'v0.8.6: Slack refused it.' },
  { id: 'bot-delete-slack', surface: BOTS, query: '&slack=connected&slackmanage=complete&slackchannel=1', steps: [botPage, gear, click('gear-delete'), waitFor('bot-delete-slack-app')], note: 'v0.8.6: the box for its Slack app starts empty.' },
  { id: 'bot-delete-slack-ticked', surface: BOTS, query: '&slack=connected&slackmanage=complete&slackchannel=1', steps: [botPage, gear, click('gear-delete'), click('bot-delete-slack-app')], note: 'v0.8.6: the button says so.' },
  { id: 'bot-delete-slack-nopair', surface: BOTS, query: '&slack=connected&slackmanage=first&slackchannel=1', steps: [botPage, gear, click('gear-delete'), waitFor('bot-delete-slack-app')], note: 'v0.8.6: without the app configuration tokens Gian can’t delete it.' },
  { id: 'bot-deleted-refused', surface: 'Toasts', query: '&slack=connected&slackmanage=complete&slackchannel=app', steps: [botPage, gear, click('gear-delete'), click('bot-delete-slack-app'), click('bot-delete-confirm'), pause(500)], note: 'v0.8.6: the bot is deleted, its app isn’t.' },
  { id: 'panels-preview', surface: 'Panels (Browser, Terminal, Preview)', query: '&panels=1&preview=file', settle: 2500, steps: [cartSession, click('topbar-mode-preview')], note: 'Browser and Terminal are desktop-only; the harness shows them disabled.' },
  { id: 'panels-files', surface: 'Panels (Browser, Terminal, Preview)', query: '&panels=1&preview=file', settle: 2500, steps: [cartSession, click('session-side-tab-file')] },
  { id: 'panels-git', surface: 'Panels (Browser, Terminal, Preview)', query: '&panels=1&preview=file', settle: 2500, steps: [cartSession, click('session-side-tab-git')] },

  // Settings
  // v0.8.2 WS-3a: one scene per flat item (no General › More). The shell is
  // shot with each group active: App (General), Conversations (Chat),
  // Agents (Automations), Workbench (Files & Git), Data (Archive), and the
  // profile row (Profile & Account).
  { id: 'settings-general', surface: 'Settings › General', query: '&folders=1', steps: [settings('general')], mockup: 'settings-shell#general' },
  { id: 'settings-profile', surface: 'Settings › Profile', query: '', steps: [settings('profile')], note: 'Profile & Account: Profile merged with General › Account.' },
  { id: 'settings-appearance', surface: APR_SURFACE, query: '', steps: [APPEARANCE], note: 'In a browser (no vibrancy) the translucency controls are hidden; Zoom stays.' },
  { id: 'appearance-mac', surface: APR_SURFACE, query: `${MAC}&trans=off`, steps: [APPEARANCE], note: 'The macOS app: the mode, the theme in use, every theme in one list, the Sidebar group.' },
  { id: 'appearance-saved', surface: APR_SURFACE, query: OWN, steps: [APPEARANCE], note: 'v0.8.4: the user\'s own themes, newest first, one of them in use with its window gradient and rail scrim.' },
  { id: 'appearance-saved-menu', surface: APR_SURFACE, query: OWN, steps: [APPEARANCE, themeMenu], note: 'v0.8.4: a saved theme\'s menu: Rename, Edit, Duplicate, Share, Delete.' },
  { id: 'appearance-surprise', surface: APR_SURFACE, query: '&saved=2&seeds=7', steps: [APPEARANCE, click('theme-surprise')], note: 'v0.8.4: a Surprise me result is tried out, with Save beside it.' },
  { id: 'appearance-save', surface: APR_SURFACE, query: '&saved=2&seeds=7', steps: [APPEARANCE, click('theme-surprise'), click('theme-save')], note: 'v0.8.4: the name of a theme to save, with a suggestion from its colours.' },
  { id: 'appearance-editor', surface: APR_SURFACE, query: '&saved=2', steps: [APPEARANCE, click('theme-new')], note: 'v0.8.4: the editor of four colours, opened by New theme; the window shows them.' },
  { id: 'appearance-note', surface: 'Theme note', query: '&lightskin=harbor&note=harbor,nocturne', steps: [], note: 'v0.8.4: said once after the update, until somebody closes it.' },
  { id: 'appearance-sidebar', surface: APR_SURFACE, query: MAC, steps: [APPEARANCE, scrollSettingsTo('appearance-translucency')], note: 'The Default theme starts translucent; no "Use the theme\'s default".' },
  { id: 'appearance-window-locked', surface: APR_SURFACE, query: `${MAC}&slacktheme=jade&trans=on&op=60`, steps: [APPEARANCE, scrollSettingsTo('appearance-translucency')], note: 'A Slack theme on screen: the switch is off and locked with its reason, the slider disabled at 100%; the stored on/60% is kept.' },
  { id: 'appearance-opacity', surface: APR_SURFACE, query: `${MAC}&trans=on&op=70`, steps: [APPEARANCE, scrollSettingsTo('appearance-translucency')], note: 'Translucency on at the stored 70% (slider and value), "Use the theme\'s default" in the group title.' },
  { id: 'appearance-opacity-clamped', surface: APR_SURFACE, query: `${MAC}&lightskin=harbor&trans=on&op=55`, steps: [APPEARANCE, scrollSettingsTo('appearance-translucency')], note: 'Harbor allows 80% to 95%, so the stored 55% paints as 80% ("Raised to 80%…"); Tidewater (dark) paints 55%.' },
  { id: 'appearance-popover', surface: 'Avatar popover', query: '&lightskin=harbor', keepMouse: true, steps: [click('topbar-avatar')], note: 'Light / Dark / System and the theme in use (Harbor / Tidewater), which opens Settings › Appearance.' },
  { id: 'settings-notifications', surface: 'Settings › General › Notifications & Updates', query: '', steps: [settings('notifications')], note: 'NotificationsPage (WS-3b): Notify me about, On this device.' },
  { id: 'settings-shortcuts', surface: 'Settings › General › Shortcuts', query: '', steps: [settings('shortcuts')], mockup: 'settings-shell#shortcuts', note: 'ShortcutsPage (WS-3b): one-line rows in groups.' },
  { id: 'settings-shortcuts-search', surface: 'Settings › General › Shortcuts', query: '', steps: [settings('shortcuts'), fill('settings8-shortcuts-search', 'session')], note: 'Header search filters rows by label (WS-3b).' },
  { id: 'settings-shortcuts-recording', surface: 'Settings › General › Shortcuts', query: '', keepMouse: true, steps: [settings('shortcuts'), click('.shortcut-capture[aria-label="New session"]')], note: 'Recording a binding (WS-3b).' },
  { id: 'settings-chat', surface: 'Settings › Chat (+ Translation)', query: '', steps: [settings('chat')], note: 'ChatPage (WS-3b); Run bots is not here (owner decision Q6).' },
  { id: 'settings-translation', surface: 'Settings › Chat (+ Translation)', query: '', steps: [settings('translation')], note: 'TranslationPage (WS-3b).' },
  // v0.8.4: Settings › Company IM was removed. Its old deep link opens General.
  { id: 'v084-company-im-deep-link', surface: 'Settings › General', query: '', steps: [settings('company-im')], note: 'v0.8.4: the retired company-im key lands on General.' },
  // Settings › Slack Bridge (0.8.2 WS-3d states, then the 0.8.3 WS-4 ones).
  ...(includeSlackBridge ? [
  { id: 'settings-slack-bridge', surface: SB_SURFACE, query: '&slack=connected', steps: [SB, SB_PAGE] },
  { id: 'slack-bridge-setup', surface: SB_SURFACE, query: '&slack=setup', steps: [SB, SB_PAGE], mockup: 'slack-bridge#setup' },
  { id: 'slack-bridge-empty', surface: SB_SURFACE, query: '&slack=empty', steps: [SB, SB_PAGE], mockup: 'slack-bridge#empty' },
  { id: 'slack-bridge-connected', surface: SB_SURFACE, query: '&slack=connected', steps: [SB, SB_PAGE, SB_BOTS], mockup: 'slack-bridge#connected' },
  { id: 'slack-bridge-connecting', surface: SB_SURFACE, query: '&slack=connecting', steps: [SB, SB_PAGE, SB_BOTS], mockup: 'slack-bridge#connecting', note: 'Spinners are frozen by the shot.' },
  { id: 'slack-bridge-error', surface: SB_SURFACE, query: '&slack=error', steps: [SB, SB_PAGE, SB_BOTS], mockup: 'slack-bridge#error' },
  { id: 'slack-bridge-stopped', surface: SB_SURFACE, query: '&slack=stopped', steps: [SB, SB_PAGE, SB_BOTS], mockup: 'slack-bridge#stopped' },
  { id: 'slack-bridge-dm-error', surface: SB_SURFACE, query: '&slack=dm-error', steps: [SB, SB_PAGE, SB_BOTS], mockup: 'slack-bridge#dm-error' },
  { id: 'slack-bridge-menu', surface: SB_SURFACE, query: '&slack=connected', keepMouse: true, steps: [SB, SB_PAGE, SB_BOTS, click('sb-bot-more-bot-01'), waitFor('[role="menu"]')], mockup: 'slack-bridge#menu' },
  { id: 'slack-bridge-test-ok', surface: SB_SURFACE, query: '&slack=connected', steps: [SB, SB_PAGE, SB_BOTS, click('sb-bot-test-button-bot-01'), waitFor('sb-bot-test-bot-01')], mockup: 'slack-bridge#test-ok' },
  { id: 'slack-bridge-test-fail', surface: SB_SURFACE, query: '&slack=error', steps: [SB, SB_PAGE, SB_BOTS, click('sb-bot-test-button-bot-02'), waitFor('sb-bot-test-bot-02')], mockup: 'slack-bridge#test-fail' },
  { id: 'slack-bridge-bind-manifest', surface: SB_SURFACE, query: '&slack=connected', steps: [SB, SB_PAGE, SB_BOTS, click('sb-bot-connect-bot-03'), click('sb-connect-show-manifest'), waitFor('sb-connect-manifest')], mockup: 'slack-bridge#bind-manifest' },
  { id: 'slack-bridge-bind-tokens', surface: SB_SURFACE, query: '&slack=connected', steps: sbConnect, mockup: 'slack-bridge#bind-tokens' },
  { id: 'slack-bridge-bind-checking', surface: SB_SURFACE, query: '&slack=connected&slackhang=bind', steps: [...sbConnect, click('sb-connect-submit')], mockup: 'slack-bridge#bind-checking' },
  { id: 'slack-bridge-bind-failed', surface: SB_SURFACE, query: '&slack=connected&slackbind=fail', steps: [...sbConnect, click('sb-connect-submit'), waitFor('sb-connect-failed')], mockup: 'slack-bridge#bind-failed' },
  { id: 'slack-bridge-replace', surface: SB_SURFACE, query: '&slack=error', steps: [SB, SB_PAGE, SB_BOTS, click('[data-testid="sb-bot-error-bot-02"] button'), fill('sb-replace-app-token', 'xapp-EXAMPLE-0000-0000')], mockup: 'slack-bridge#replace' },
  { id: 'slack-bridge-primary', surface: SB_SURFACE, query: '&slack=connected', steps: [SB, SB_PAGE, SB_BOTS, click('sb-setup-more'), click('[role="menuitem"]:has-text("Replace tokens…")'),
    fill('sb-setup-app-input', 'xapp-EXAMPLE-0000-0000'), click('sb-setup-tokens-check'), waitFor('sb-setup-tokens-result')], note: 'v0.8.6: all three tokens of Gian’s own app in one dialog; an older Host.' },
  { id: 'slack-bridge-primary-test', surface: SB_SURFACE, query: '&slack=connected', steps: [SB, SB_PAGE, SB_BOTS, click('sb-setup-test-button'), waitFor('sb-setup-test')], note: 'v0.8.6: the test is on the Workspace setup card.' },
  { id: 'slack-bridge-unmap', surface: SB_SURFACE, query: '&slack=connected', steps: [SB, SB_PAGE, SB_CHANNELS, click('sb-channel-stop-ch-release-notes'), click('sb-stop-confirm'), waitFor('.ui-toast')], mockup: 'slack-bridge#unmap', note: '0.8.3: Stop relaying asks first (sb-stop-dialog).' },
  { id: 'slack-bridge-dirty', surface: SB_SURFACE, query: '&slack=connected', steps: sbDirty, mockup: 'slack-bridge#dirty', note: 'Two reactions and one channel; the mockup also turns on automatic channels.' },
  { id: 'slack-bridge-saving', surface: SB_SURFACE, query: '&slack=connected&slackhang=config', steps: [...sbDirty, click('sb-save')], mockup: 'slack-bridge#saving' },
  { id: 'slack-bridge-unbind', surface: SB_SURFACE, query: '&slack=connected', steps: [SB, SB_PAGE, SB_BOTS, click('sb-bot-more-bot-01'), click('[role="menuitem"]:has-text("Disconnect from Slack…")'), waitFor('sb-unbind-dialog')], mockup: 'slack-bridge#unbind' },
  // 0.8.3: without `features.slackBridge` the item is hidden (no unavailable page to open from the nav).
  { id: 'slack-bridge-no-capability', surface: SB_SURFACE, query: '&slack=no-capability', steps: [settings('chat'), pause(600)], note: '0.8.3 WS-4: features.slackBridge false; Conversations lists no Slack Bridge (v0.8.4: opened from Chat, Company IM is gone).' },
  { id: 'slack-bridge-discovery', surface: SB_SURFACE, query: '&slack=discovery', steps: [SB, SB_PAGE], note: '0.8.3 WS-4: running, owner token and app management pair saved, three discovered channels.' },
  { id: 'slack-bridge-discovery-channels', surface: SB_SURFACE, query: '&slack=discovery', steps: [SB, SB_PAGE, SB_CHANNELS], note: '0.8.3 WS-4: Channels with Slack/Gian ids, relay state, last sync and Sync now.' },
  { id: 'slack-bridge-syncing', surface: SB_SURFACE, query: '&slack=syncing', steps: [SB, SB_PAGE, SB_CHANNELS], note: '0.8.3 WS-4: a discovery pass running (status polled every 2 s only now).' },
  { id: 'slack-bridge-undelivered', surface: SB_SURFACE, query: '&slack=undelivered', steps: [SB, SB_PAGE, SB_CHANNELS], note: '0.8.4: messages that never reached Slack, one line per conversation.' },
  { id: 'slack-bridge-sync-error', surface: SB_SURFACE, query: '&slack=sync-error', steps: [SB, SB_PAGE, SB_CHANNELS], note: '0.8.3 WS-4: syncErrorCode missing_scope.' },
  { id: 'slack-bridge-stop-relay', surface: SB_SURFACE, query: '&slack=discovery', steps: [SB, SB_PAGE, SB_CHANNELS, click('sb-channel-stop-ch-launch-plan'), waitFor('sb-stop-dialog')], note: '0.8.3 WS-4: Stop relaying confirm (local history is kept).' },
  { id: 'slack-bridge-owner-token', surface: SB_SURFACE, query: '&slack=connected', steps: [SB, SB_PAGE, SB_BOTS, click('sb-setup-user-set'), waitFor('sb-setup-tokens-dialog'), fill('sb-setup-user-input', 'xoxp-EXAMPLE-0000-0000')], note: 'v0.8.6: the owner’s user token alone, from its line on the card (masked field).' },
  { id: 'slack-bridge-app-tokens', surface: SB_SURFACE, query: '&slack=connected', steps: [SB, SB_PAGE, SB_BOTS, click('sb-setup-pair-set'), waitFor('sb-app-tokens-dialog')], note: 'v0.8.6: the app configuration tokens, from their line on the card.' },
  // v0.8.6: the Workspace setup card on a Host that keeps Slack and Gian the same (`&slackmanage=`), in every state.
  { id: 'slack-trouble-channel', surface: SB_SURFACE, query: '&slack=connected&slackmanage=complete&slackwarning=conversations.rename%7Cch-design-review%7Cmissing_scope', steps: [SB, SB_PAGE, SB_CHANNELS, waitFor('sb-channel-trouble')], note: 'v0.8.6: a change of a channel that Slack refused.' },
  { id: 'slack-trouble-several', surface: SB_SURFACE, query: '&slack=connected&slackmanage=complete&slackwarning=conversations.setTopic%7Cch-release-notes%7Crate_limited,conversations.rename%7Cch-design-review%7Cmissing_scope', steps: [SB, SB_PAGE, SB_CHANNELS, waitFor('sb-channel-trouble')], note: 'v0.8.6: two changes that Slack refused, the newest first.' },
  { id: 'slack-trouble-bot', surface: SB_SURFACE, query: '&slack=connected&slackmanage=complete&slackwarning=apps.manifest.update%7Cbot-02%7Crate_limited', steps: [SB, SB_PAGE, SB_BOTS, waitFor('sb-bot-trouble-bot-02')], note: 'v0.8.6: a change of a bot that Slack refused.' },
  { id: 'slack-left-app', surface: SB_SURFACE, query: '&slack=connected&slackmanage=complete&slackleft=1', steps: [SB, SB_PAGE, SB_BOTS, waitFor('sb-left-delete-bot-05')], note: 'v0.8.6: a bot deleted in Gian whose Slack app is left.' },
  { id: 'slack-left-app-delete', surface: SB_SURFACE, query: '&slack=connected&slackmanage=complete&slackleft=1', steps: [SB, SB_PAGE, SB_BOTS, click('sb-left-delete-bot-05'), waitFor('sb-left-dialog')], note: 'v0.8.6: its own Yes for the second try.' },
  { id: 'slack-setup-first', surface: SB_SURFACE, query: '&slack=setup&slackmanage=first', steps: [SB, SB_PAGE, SB_BOTS], note: 'v0.8.6: nothing is saved yet; the bridge is off.' },
  { id: 'slack-setup-first-tokens', surface: SB_SURFACE, query: '&slack=setup&slackmanage=first', steps: [SB, SB_PAGE, SB_BOTS, click('sb-setup-open'), waitFor('sb-setup-tokens-dialog')], note: 'v0.8.6: the first run: steps, the manifest and three fields.' },
  { id: 'slack-setup-half', surface: SB_SURFACE, query: '&slack=connected&slackmanage=half', steps: [SB, SB_PAGE, SB_BOTS], note: 'v0.8.6: some of the five things are missing.' },
  { id: 'slack-setup-unchecked', surface: SB_SURFACE, query: '&slack=connected&slackmanage=unchecked', steps: [SB, SB_PAGE, SB_BOTS], note: 'v0.8.6: everything is saved, nobody has looked at the permissions.' },
  { id: 'slack-setup-lacks', surface: SB_SURFACE, query: '&slack=connected&slackmanage=lacks', steps: [SB, SB_PAGE, SB_BOTS], note: 'v0.8.6: an app from an older version needs the update.' },
  { id: 'slack-setup-update', surface: SB_SURFACE, query: '&slack=connected&slackmanage=lacks', steps: [SB, SB_PAGE, SB_BOTS, click('sb-setup-review'), waitFor('sb-app-update-dialog')], note: 'v0.8.6: what the update adds, in words.' },
  { id: 'slack-setup-waiting', surface: SB_SURFACE, query: '&slack=connected&slackmanage=lacks', steps: [SB, SB_PAGE, SB_BOTS, click('sb-setup-review'), click('sb-app-update-confirm'), waitFor('sb-setup-waiting')], note: 'v0.8.6: updated in Slack, not installed again: not done.' },
  { id: 'slack-setup-waiting-kept', surface: SB_SURFACE, query: '&slack=connected&slackmanage=pending', steps: [SB, SB_PAGE, SB_BOTS, waitFor('sb-setup-check')], note: 'v0.8.6: the same in another browser, from the Host’s own word.' },
  { id: 'slack-setup-waiting-old', surface: SB_SURFACE, query: '&slack=connected&slackmanage=pending', steps: [SB, SB_PAGE, SB_BOTS, click('sb-setup-check-now'), pause(400)], note: 'v0.8.6: a check finds that the tokens are still the old ones.' },
  { id: 'slack-setup-done', surface: SB_SURFACE, query: '&slack=connected&slackmanage=complete', steps: [SB, SB_PAGE, SB_BOTS], note: 'v0.8.6: everything is there: one line for each thing.' },
  { id: 'slack-setup-menu', surface: SB_SURFACE, query: '&slack=connected&slackmanage=complete', keepMouse: true, steps: [SB, SB_PAGE, SB_BOTS, click('sb-setup-more'), waitFor('[role="menu"]')], note: 'v0.8.6: what the card can still do when it is done.' },
  { id: 'slack-setup-bad-app', surface: SB_SURFACE, query: '&slack=connected&slackmanage=bad-app', steps: [SB, SB_PAGE, SB_BOTS], note: 'v0.8.6: Slack no longer accepts the app-level token.' },
  { id: 'slack-setup-bad-user', surface: SB_SURFACE, query: '&slack=connected&slackmanage=bad-user', steps: [SB, SB_PAGE, SB_BOTS, click('sb-setup-test-button'), waitFor('sb-setup-test')], note: 'v0.8.6: the test finds a user token that Slack refuses.' },
  { id: 'slack-setup-bad-pair', surface: SB_SURFACE, query: '&slack=connected&slackmanage=bad-pair', steps: [SB, SB_PAGE, SB_BOTS], note: 'v0.8.6: the app configuration tokens are refused.' },
  { id: 'slack-setup-expired', surface: SB_SURFACE, query: '&slack=connected&slackmanage=expired', steps: [SB, SB_PAGE, SB_BOTS], note: 'v0.8.6: the app configuration tokens ran out.' },
  { id: 'slack-setup-offline', surface: SB_SURFACE, query: '&slack=connected&slackmanage=offline', steps: [SB, SB_PAGE, SB_BOTS], note: 'v0.8.6: the check couldn’t reach Slack.' },
  { id: 'slack-setup-member', surface: SB_SURFACE, query: '&slack=connected&slackmanage=complete', steps: [SB, SB_PAGE, SB_BOTS, click('sb-setup-member-more'), click('[role="menuitem"]:has-text("Change…")'), waitFor('sb-member-dialog')], note: 'v0.8.6: the member ID in its own small dialog.' },
  { id: 'slack-setup-remove', surface: SB_SURFACE, query: '&slack=connected&slackmanage=complete', steps: [SB, SB_PAGE, SB_BOTS, click('sb-setup-user-more'), click('[role="menuitem"]:has-text("Remove…")'), waitFor('sb-clear-user-dialog')], note: 'v0.8.6: what stops working without the user token.' },
  { id: 'slack-bridge-app-created', surface: SB_SURFACE, query: '&slack=apps', steps: [SB, SB_PAGE, SB_BOTS, click('sb-bot-create-app-bot-03'), waitFor('sb-app-created-bot-03')], note: '0.8.3 WS-4: Create Slack app answered install_required; Install in Slack / Generate app token, then Connect.' },
  { id: 'slack-bridge-app-connect', surface: SB_SURFACE, query: '&slack=apps', steps: [SB, SB_PAGE, SB_BOTS, click('sb-bot-create-app-bot-03'), click('sb-app-connect-bot-03'), waitFor('sb-connect-dialog')], note: '0.8.3 WS-4: bind + verify opens on Paste tokens with the new app ID.' },
  { id: 'slack-bridge-app-update', surface: SB_SURFACE, query: '&slack=apps', keepMouse: true, steps: [SB, SB_PAGE, SB_BOTS, click('sb-bot-more-bot-01'), click('[role="menuitem"]:has-text("Update Slack app…")'), waitFor('sb-app-update-dialog')], note: '0.8.3 WS-4: Update replaces the manifest (warning).' },
  { id: 'slack-bridge-app-delete', surface: SB_SURFACE, query: '&slack=apps', steps: [SB, SB_PAGE, SB_BOTS, click('sb-bot-more-bot-01'), click('[role="menuitem"]:has-text("Delete Slack app…")'), fill('sb-app-delete-input', 'A0EXAMPLE0')], note: '0.8.3 WS-4: Delete needs the exact app ID (partly typed: Delete stays disabled).' },
  ] : []),
  { id: 'settings-automations', surface: 'Settings › Automations', query: '&automations=1', steps: [settings('automations')], mockup: 'settings-shell#automations' },
  // v0.8.2 WS-3c: the List-detail states (shared title row; the list, a detail, the empty state, the actions menu).
  { id: 'settings-automations-session', surface: 'Settings › Automations', query: '&automations=1', steps: [settings('automations'), click('auto8-row-bump'), waitFor('auto8-when')], note: 'WS-3c: a Session target in the detail.' },
  { id: 'settings-automations-menu', surface: 'Settings › Automations', query: '&automations=1&caps=mock', keepMouse: true, steps: [settings('automations'), waitFor('auto8-when'), click('auto8-title-menu')], note: 'WS-3c: the ⋯ actions menu.' },
  { id: 'settings-automations-filter', surface: 'Settings › Automations', query: '&automations=1', steps: [settings('automations'), click('auto8-filter-session'), waitFor('auto8-when')], note: 'WS-3c: the Session filter on the title row.' },
  { id: 'settings-automations-empty', surface: 'Settings › Automations', query: '&automations=1&schedules=none&caps=mock', steps: [settings('automations'), waitFor('auto8-empty')], note: 'WS-3c: no automations yet (empty state with New).' },
  { id: 'settings-automations-new', surface: 'Settings › Automations', query: '&automations=1&caps=mock', steps: [settings('automations'), click('auto8-new-button')], note: 'WS-3c: the New automation dialog.' },
  { id: 'settings-connectors', surface: 'Settings › Connectors & MCP', query: '&automations=1', steps: [settings('connectors')] },
  { id: 'settings-connectors-builtin', surface: 'Settings › Connectors & MCP', query: '&automations=1', steps: [settings('connectors'), click('[data-testid="conn8-row-gian-builtin"]')], note: 'WS-3c: Gian Built-in MCP (always on).' },
  { id: 'settings-connectors-filter', surface: 'Settings › Connectors & MCP', query: '&automations=1', steps: [settings('connectors'), click('conn8-filter-inbound'), click('[data-testid="conn8-row-inbound:build monitor"]'), waitFor('conn8-inbound')], note: 'WS-3c: the Inbound filter on the title row; an inbound connector with its connected bot and the flattened configuration card.' },
  { id: 'settings-connectors-empty', surface: 'Settings › Connectors & MCP', query: '', steps: [settings('connectors')], note: 'WS-3c: nothing registered yet (built-ins only).' },
  // v0.8.8: a Host that ends connectors by itself (`&connectors=ends`).
  { id: 'connectors-ends', surface: 'Connectors', query: '&connectors=ends', steps: [scope('connectors'), click('[data-testid="conn8-row-inbound:build monitor"]'), waitFor('conn8-inbound')], note: 'v0.8.8: what is left of one with an end, beside one without.' },
  { id: 'connectors-ended', surface: 'Connectors', query: '&connectors=ends', steps: [scope('connectors'), click('[data-testid="conn8-row-inbound:load test"]'), waitFor('conn8-inbound')], note: 'v0.8.8: ended by time and by number: why, and a new one in its place.' },
  { id: 'connectors-ended-send', surface: 'Connectors', query: '&connectors=ends', steps: [scope('connectors'), click('[data-testid="conn8-row-inbound:release"]'), click('conn8-tab-send'), waitFor('conn8-send-over')] },
  { id: 'connectors-again', surface: 'Connectors', query: '&connectors=ends', steps: [scope('connectors'), click('[data-testid="conn8-row-inbound:load test"]'), clickFirst('[data-testid="conn8-again"]'), waitFor('conn8-add-ends')], note: 'v0.8.8: a new one with the same ends.' },
  { id: 'connectors-again-wrong', surface: 'Connectors', query: '&connectors=ends', steps: [scope('connectors'), click('[data-testid="conn8-row-inbound:load test"]'), clickFirst('[data-testid="conn8-again"]'), fill('conn8-add-time', '4000'), fill('conn8-add-events', 'many'), click('conn8-add-next')], note: 'v0.8.8: ends the Host doesn’t take.' },
  { id: 'connectors-again-done', surface: 'Connectors', query: '&connectors=ends', steps: [scope('connectors'), click('[data-testid="conn8-row-inbound:load test"]'), clickFirst('[data-testid="conn8-again"]'), click('conn8-add-next'), waitFor('conn8-finished')] },
  { id: 'connectors-agents', surface: 'Connectors', query: '&connectors=agents', steps: [scope('connectors'), click('conn8-row-agents')], note: 'v0.8.6: one switch for each agent and server.' },
  { id: 'connectors-agents-off', surface: 'Connectors', query: '&connectors=agents-off', steps: [scope('connectors'), click('conn8-row-agents')], note: 'v0.8.6: servers that are off or don’t work.' },
  { id: 'connectors-agents-old', surface: 'Connectors', query: '&connectors=agents-old', steps: [scope('connectors'), click('conn8-row-agents')], note: 'v0.8.6: bots had switches of their own.' },
  { id: 'connectors-agents-computer-use', surface: 'Connectors', query: '&connectors=agents', steps: [scope('connectors'), click('conn8-row-computer-use')], note: 'v0.8.6: the agents on one server’s page.' },
  { id: 'settings-connectors-add', surface: 'Settings › Connectors & MCP', query: '&automations=1', steps: [settings('connectors'), click('conn8-add-button')], note: 'WS-3c: the Add dialog.' },
  { id: 'settings-files', surface: 'Settings › General › Workbench', query: '', steps: [settings('files')], mockup: 'settings-shell#files', note: 'FilesGitPage (WS-3b): Files, Diffs, History, Side Chat.' },
  { id: 'settings-browser', surface: 'Settings › General › Browser & Terminal', query: '', steps: [settings('browser')], note: 'BrowserPage (WS-3b); clearing Browser data is desktop-only.' },
  { id: 'settings-terminal', surface: 'Settings › General › Browser & Terminal', query: '', steps: [settings('terminal')], note: 'TerminalPage (WS-3b); Reset defaults in the header.' },
  { id: 'settings-bot-activity', surface: 'Settings › Agents', query: '&botwork=all', steps: [settings('bot-activity'), waitFor('tool-activity-all')], note: 'v0.8.8: how Gian’s own tools work for the bots.' },
  { id: 'settings-bot-activity-none', surface: 'Settings › Agents', query: '&botwork=all&calls=none', steps: [settings('bot-activity'), waitFor('tool-activity-none')] },
  { id: 'settings-openwith', surface: 'Settings › General › Open with', query: '', steps: [settings('openwith')], note: 'OpenWithPage (WS-3b).' },
  { id: 'settings-archive', surface: 'Settings › General › Archive', query: '', steps: [settings('archive')], note: 'ArchivePage (WS-3b): list rows grouped by Repo.' },
  { id: 'settings-updates', surface: 'Settings › General › Notifications & Updates', query: '', steps: [settings('updates')], note: 'UpdatesPage (WS-3b); automatic updates are desktop-only.' },

  // Agents (v0.8.2 WS-4a): `&agents=seed` + the fixture Proxies seed (harness/acceptance/proxies-seed.ts):
  // `&proxies=<scenario>` sets the Claude Code proxy state, `&agentstate=v3|v6` the Codex runtime, `&launch=off` V15.
  // v0.8.8: how the bots pick an agent (delegation-seed.ts).
  { id: 'delegation', surface: DG_SURFACE, query: '&delegation=all', steps: DG, note: 'Every field of Atlas, Cedar off with a reason, Grove off without one, Inlet turned off in Agents.' },
  { id: 'delegation-defaults', surface: DG_SURFACE, query: '&delegation=defaults', steps: DG },
  { id: 'delegation-one', surface: DG_SURFACE, query: '&delegation=one', steps: DG },
  { id: 'delegation-none', surface: DG_SURFACE, query: '&delegation=none', steps: [settings('delegation'), waitFor('delegation-none')] },
  { id: 'delegation-long', surface: DG_SURFACE, query: '&delegation=long', steps: DG, note: '512 bytes of plan and of reason, and a long name: one line each, whole on hover.' },
  { id: 'delegation-unknown', surface: DG_SURFACE, query: '&delegation=unknown', steps: DG, note: 'Atlas has a field that this version doesn’t know: it can only be looked at.' },
  { id: 'delegation-older', surface: DG_SURFACE, query: '&delegation=older', steps: [settings('agents'), pause(600)], note: 'A Host from before it: the page isn’t there.' },
  { id: 'delegation-broken', surface: DG_SURFACE, query: '&delegation=broken', steps: [settings('delegation'), waitFor('delegation-failed')] },
  { id: 'delegation-offline', surface: DG_SURFACE, query: '&delegation=offline', steps: [settings('delegation'), waitFor('delegation-failed')] },
  { id: 'delegation-routes', surface: DG_SURFACE, query: '&delegation=all', steps: [...DG_ROUTES, click('delegation-route-open-ag-atlas'), toEnd('.ui-page-body, .set-main > *')], note: 'Who would get standard work, and why Atlas is first.' },
  { id: 'delegation-nobody', surface: DG_SURFACE, query: '&delegation=nobody', steps: [...DG, scrollTo('delegation-routes'), waitFor('delegation-routes-nobody')], note: '409 is an answer.' },
  { id: 'delegation-dialog', surface: DG_SURFACE, query: '&delegation=all', steps: DG_DIALOG },
  { id: 'delegation-dialog-end', surface: DG_SURFACE, query: '&delegation=all', steps: [...DG_DIALOG, toEnd('.ui-dialog-scroll')] },
  { id: 'delegation-dialog-off', surface: DG_SURFACE, query: '&delegation=all', steps: [...DG, click('delegation-open-ag-cedar'), waitFor('delegation-dialog')], note: 'Off: the reason has a field.' },
  { id: 'delegation-dialog-long', surface: DG_SURFACE, query: '&delegation=long', steps: [...DG_DIALOG, toEnd('.ui-dialog-scroll')], note: '32 tags.' },
  { id: 'delegation-refused', surface: DG_SURFACE, query: '&delegation=refused', steps: DG_SAVE, note: '400: the Host’s no stands at its field.' },
  { id: 'delegation-gone', surface: DG_SURFACE, query: '&delegation=gone', steps: DG_SAVE, note: '404: the agent was deleted meanwhile.' },
  { id: 'delegation-save-broken', surface: DG_SURFACE, query: '&delegation=save-broken', steps: DG_SAVE, note: '500: what was typed stays.' },
  { id: 'delegation-save-offline', surface: DG_SURFACE, query: '&delegation=save-offline', steps: DG_SAVE },
  { id: 'delegation-reset', surface: DG_SURFACE, query: '&delegation=all', steps: [...DG_DIALOG, click('delegation-reset'), pause(300)] },
  { id: 'delegation-agent-line', surface: 'Settings › Agents & Usage', query: '&delegation=all', steps: [settings('agents'), click('agent-row-ag-atlas'), click('agent-tab-defaults'), waitFor('agent-delegation')], note: 'The line on an agent’s own page.' },
  { id: 'agents-list', surface: 'Settings › Agents & Usage', query: '&agents=seed', steps: [settings('agents')], mockup: 'skins#agents' },
  { id: 'agents-ready', surface: 'Settings › Agents & Usage', query: '&agents=seed', steps: [settings('agents'), click('agent-row-ag-claude'), previewReady], mockup: 'agents#ready', note: 'V1 Ready, managed runtime; the Launch editor with locked and own arguments, environment and preview (WS-4c).' },
  { id: 'agents-tab-defaults', surface: 'Settings › Agents & Usage', query: '&agents=seed', steps: [settings('agents'), click('agent-row-ag-claude'), click('agent-tab-defaults')] },
  { id: 'agents-tab-usage', surface: 'Settings › Agents & Usage', query: '&agents=seed', steps: [settings('agents'), click('agent-row-ag-claude'), click('agent-tab-usage')] },
  { id: 'agents-tab-home', surface: 'Settings › Agents & Usage', query: '&agents=seed', steps: [settings('agents'), click('agent-row-ag-claude'), click('agent-tab-home')] },
  { id: 'agents-unverified', surface: 'Settings › Agents & Usage', query: '&agents=seed&agentstate=v2', steps: [settings('agents'), click('agent-row-ag-codex'), previewReady], mockup: 'agents#unverified', note: 'V2 Unverified: the saved custom runtime reports 0.53.0 (WS-4c).' },
  { id: 'agents-unverified-probe', surface: 'Settings › Agents & Usage', query: '&agents=seed', keepMouse: true, steps: [settings('agents'), click('agent-row-ag-claude'), click('agent-runtime-kind-custom'), click('agent-runtime-input'), type('/opt/tools/claude-next'), click('agent-recheck-runtime'), waitFor('agent-runtime-v2')], mockup: 'agents#unverified', note: 'V2 from the probe of an unsaved custom path, with Use anyway (WS-4c).' },
  { id: 'agents-missing', surface: 'Settings › Agents & Usage', query: '&agents=seed', steps: [settings('agents'), click('agent-row-ag-codex')], mockup: 'agents#missing', note: 'V4 Not found (custom path).' },
  { id: 'agents-checking', surface: 'Settings › Agents & Usage', query: '&agents=seed&agentstate=v6', steps: [settings('agents'), click('agent-row-ag-codex'), click('agent-recheck-runtime'), pause(300)], mockup: 'agents#checking', note: 'V6 Checking.' },
  { id: 'agents-args-error', surface: 'Settings › Agents & Usage', query: '&agents=seed&agentstate=ok', keepMouse: true, steps: [settings('agents'), click('agent-row-ag-codex'), previewReady, click('agent-arg-add'), type('--json'), key('Enter'), type('--note "unfinished'), key('Enter'), click('agent-env-add'), type('GIAN_HOST_BINDING_KEY'), click(`${envRow('GIAN_HOST_BINDING_KEY')} [data-testid="agent-env-secret"]`), click(`${envRow('GIAN_HOST_BINDING_KEY')} [data-testid="agent-env-value"]`), type('abc'), pause(400)], mockup: 'agents#args-error', note: 'V8/V9/V11: a locked flag, an unclosed quote and a Gian key (WS-4c).' },
  { id: 'agents-dirty', surface: 'Settings › Agents & Usage', query: '&agents=seed', keepMouse: true, steps: launchDirty, mockup: 'agents#dirty', note: 'V12 Unsaved arguments and variables with the sticky bar (WS-4c).' },
  { id: 'agents-restart', surface: 'Settings › Agents & Usage', query: '&agents=seed', keepMouse: true, steps: [...launchDirty, click('agent-launch-save'), waitFor('agents-confirm-ok')], mockup: 'agents#restart', note: 'V13 Save stops the running session: the count comes from the impact route (WS-4c).' },
  { id: 'agents-locked-reason', surface: 'Settings › Agents & Usage', query: '&agents=seed', keepMouse: true, steps: [settings('agents'), click('agent-row-ag-claude'), previewReady, click('[data-testid="agent-arg-locked"][aria-label^="--permission-mode"]')], note: 'Q12: a Set by Gian chip shows why it is locked (WS-4c).' },
  { id: 'agents-preview', surface: 'Settings › Agents & Usage', query: '&agents=seed', steps: [settings('agents'), click('agent-row-ag-claude'), previewReady, scrollTo('agent-preview-card')], note: 'Command preview, secrets masked by the Host (WS-4c).' },
  // WS-4c follow-up (Host 45cd3f12): Not set secrets, Duplicate, the install date, the unsaved guard.
  { id: 'agents-not-set', surface: 'Settings › Agents & Usage', query: '&agents=seed&launchstate=notset', steps: [settings('agents'), click('agent-row-ag-claude'), previewReady, scrollTo('agent-preview-not-set')], note: 'A saved secret without a value: Not set with Add value; the preview leaves it out and says so (WS-4c follow-up).' },
  { id: 'agents-not-set-add', surface: 'Settings › Agents & Usage', query: '&agents=seed&launchstate=notset', keepMouse: true, steps: [settings('agents'), click('agent-row-ag-claude'), previewReady, scrollTo('agent-env-card'), click('agent-env-add-value'), pause(300)], note: 'Add value opens the write-only field, with Leave not set (WS-4c follow-up).' },
  { id: 'agents-duplicate', surface: 'Settings › Agents & Usage', query: '&agents=seed', steps: [settings('agents'), click('agent-row-ag-claude'), previewReady, click('agent-launch-duplicate'), waitFor('[data-testid="agent-row-ag-claude-copy"][aria-current]'), previewReady, waitFor('.ui-toast-message'), scrollTo('agent-env-card')], note: 'Duplicate: the copy is listed and selected, its secret key came over as Not set, and the toast says so (WS-4c follow-up).' },
  { id: 'agents-duplicate-copy', surface: 'Settings › Agents & Usage', query: '&agents=seed', steps: [settings('agents'), click('agent-row-ag-claude'), previewReady, click('agent-launch-duplicate'), waitFor('[data-testid="agent-row-ag-claude-copy"][aria-current]'), previewReady, click('.ui-toast .ui-ibtn'), waitFor('agent-env-not-set'), scrollTo('agent-preview-not-set')], note: 'The copy after the toast: MY_API_TOKEN is Not set, left out of the preview until a value is saved (WS-4c follow-up).' },
  { id: 'agents-installed', surface: 'Settings › Agents & Usage', query: '&agents=seed', steps: [settings('agents'), click('agent-row-ag-claude'), previewReady, waitFor('agent-runtime-installed')], mockup: 'agents#ready', note: 'The managed Runtime card names the install date from runtimeInstalledAt (WS-4c follow-up).' },
  { id: 'agents-unsaved', surface: 'Settings › Agents & Usage', query: '&agents=seed', keepMouse: true, steps: [...launchDirty, click('agent-row-ag-codex'), waitFor('agent-launch-unsaved')], mockup: 'agents#dirty', note: 'Switching Agent with unsaved launch changes asks Discard / Keep editing (WS-4c follow-up).' },
  { id: 'agents-launch-q11', surface: 'Settings › Agents & Usage', query: '&agents=seed', steps: [settings('agents'), click('agent-row-ag-antigravity')], note: 'Q11: Agents other than Claude Code and Codex keep the read-only summary.' },
  { id: 'agents-unsupported', surface: 'Settings › Agents & Usage', query: '&agents=seed&launch=off', steps: [settings('agents'), click('agent-row-ag-claude')], mockup: 'agents#unsupported', note: 'V15: the Host has no launch support.' },
  { id: 'agents-empty', surface: 'Settings › Agents & Usage', query: '&agents=empty', steps: [settings('agents')], mockup: 'agents#empty' },
  { id: 'agents-add-dialog', surface: 'Add Agent dialog', query: '&agents=seed&proxies=available', keepMouse: true, steps: [settings('agents'), click('agents-add')] },
  { id: 'agents-integration', surface: 'Integration detail, runtime setup', query: '&agents=seed', steps: [settings('agents'), click('catalog-open-claude')] },
  { id: 'agents-px-available', surface: 'Settings › Agents & Usage', query: '&agents=seed&proxies=available', steps: [settings('agents'), click('agent-row-ag-claude')], mockup: 'agents#px-available' },
  { id: 'agents-px-downloading', surface: 'Settings › Agents & Usage', query: '&agents=seed&proxies=downloading', steps: [settings('agents'), click('agent-row-ag-claude')], mockup: 'agents#px-downloading' },
  { id: 'agents-px-verifying', surface: 'Settings › Agents & Usage', query: '&agents=seed&proxies=verifying', steps: [settings('agents'), click('agent-row-ag-claude')], mockup: 'agents#px-verifying' },
  { id: 'agents-px-installed', surface: 'Settings › Agents & Usage', query: '&agents=seed&proxies=installed', steps: [settings('agents'), click('catalog-open-claude')], mockup: 'agents#px-installed' },
  { id: 'agents-px-update', surface: 'Settings › Agents & Usage', query: '&agents=seed&proxies=update', steps: [settings('agents'), click('catalog-open-claude')], mockup: 'agents#px-update' },
  { id: 'agents-px-updating', surface: 'Settings › Agents & Usage', query: '&agents=seed&proxies=updating', steps: [settings('agents'), click('catalog-open-claude')], mockup: 'agents#px-updating' },
  { id: 'agents-px-error-checksum', surface: 'Settings › Agents & Usage', query: '&agents=seed&proxies=error-checksum', steps: [settings('agents'), click('agent-row-ag-claude')], mockup: 'agents#px-error-checksum' },
  { id: 'agents-px-error-offline', surface: 'Settings › Agents & Usage', query: '&agents=seed&proxies=error-offline', steps: [settings('agents'), click('agent-row-ag-claude')], mockup: 'agents#px-error-offline' },
  { id: 'agents-px-incompatible', surface: 'Settings › Agents & Usage', query: '&agents=seed&proxies=incompatible', steps: [settings('agents'), click('agent-row-ag-claude')], mockup: 'agents#px-incompatible' },
  { id: 'agents-px-noargs', surface: 'Settings › Agents & Usage', query: '&agents=seed&proxies=noargs', steps: [settings('agents'), click('agent-row-ag-claude')], mockup: 'agents#px-noargs' },
  { id: 'agents-px-rollback', surface: 'Settings › Agents & Usage', query: '&agents=seed&proxies=rollback', keepMouse: true, steps: [settings('agents'), click('catalog-open-claude'), click('proxy-action-rollback')], mockup: 'agents#px-rollback' },
  { id: 'agents-px-uninstall', surface: 'Settings › Agents & Usage', query: '&agents=seed&proxies=installed', keepMouse: true, steps: [settings('agents'), click('catalog-open-claude'), click('proxy-action-uninstall')], mockup: 'agents#px-uninstall' },
  { id: 'agents-px-uninstalling', surface: 'Settings › Agents & Usage', query: '&agents=seed&proxies=uninstalling', keepMouse: true, steps: [settings('agents'), click('catalog-open-claude'), click('proxy-action-uninstall'), click('agents-confirm-ok'), pause(300)], mockup: 'agents#px-uninstalling' },
  { id: 'agents-px-third-party', surface: 'Settings › Agents & Usage', query: '&agents=seed&proxies=third-party', steps: [settings('agents'), click('catalog-open-io.acme.relay')], note: 'v0.8.3 WS-2: a Proxy the app ships no logo for (neutral icon) and with no homepage link.' },
  { id: 'agents-px-catalog-stale', surface: 'Settings › Agents & Usage', query: '&agents=seed&proxies=catalog-stale', steps: [settings('agents'), click('agent-row-ag-claude')], mockup: 'agents#px-catalog-stale' },
  { id: 'agents-px-catalog-error', surface: 'Settings › Agents & Usage', query: '&agents=seed&proxies=catalog-error', steps: [settings('agents'), click('agent-row-ag-claude')], mockup: 'agents#px-catalog-error' },
  { id: 'ws7-agents-github-hint', surface: 'Settings › Agents & Usage', query: '&agents=seed&proxies=catalog-rate-limited', steps: [settings('agents'), click('agent-row-ag-claude')], note: 'v0.8.4 supersedes WS-7: a rate-limited catalog sync shows the plain catalog note; Sign in with GitHub was removed.' },
  { id: 'v084-profile-account', surface: 'Settings › Profile & Account', query: '&desktop=1', steps: [settings('profile')], note: 'v0.8.4: the Account card has no GitHub row; Agents keep their own sign-in.' },

  // v0.8.6: the nine official Agents (acceptance/nine-seed.ts), `in` signed in and set up, `out` not.
  ...[['zcode', 'in'], ['zcode', 'out'], ['mcode', 'in'], ['mcode', 'out'], ['pi', 'in'], ['pi', 'out']].flatMap(([agent, state]) => [
    ...['launch', 'defaults', 'usage', 'home'].map(tab => ({ id: `nine-${agent}-${tab}-${state}`, surface: 'Settings › Agents & Usage', query: `&nine=${state}`,
      steps: [settings('agents'), click(`agent-row-nine-${agent}`), click(`agent-tab-${tab}`), pause(500)] })),
    { id: `nine-${agent}-new-session-${state}`, surface: 'New session', query: `&nine=${state}&panels=1`, steps: [scope('bots'), nineNew(agent)] },
    { id: `nine-${agent}-session-${state}`, surface: 'Session', query: `&nine=${state}`, steps: [nineSession(agent)] },
  ]),
  // Nobody is signed in: the first message, and the same session after the sign-in.
  ...[['pi', [nineSession('pi'), pause(1500)]], ['zcode', [nineSession('zcode'), nineSay('.composer [contenteditable="true"]', 'Tidy up the release script, please.')]], ['new-session', [scope('bots'), nineNew('mcode'), nineSay('[data-testid="ns-message-input"]', 'Explain the cart tests, please.')]],
    ['details', [nineSession('pi'), pause(1500), text('Show details')]], ['began', [nineSession('pi'), pause(1500), nineSignsIn]], ['zcode-began', [nineSession('zcode'), nineSay('.composer [contenteditable="true"]', 'Tidy up the release script, please.'), nineSignsIn]],
  ].flatMap(([id, steps]) => [undefined, { width: 760, height: 900 }].map(viewport => ({ id: `nine-refused-${id}${viewport ? '-narrow' : ''}`, surface: id === 'new-session' ? 'New session' : 'Session', query: `&nine=out&first=failed${id === 'new-session' ? '&panels=1' : ''}`, steps, ...(viewport && { viewport }) }))),
  { id: 'nine-status', surface: 'Session', query: '&nine=in', steps: [nineSession('mcode'), text('Status'), pause(400)] },
  // Log in: which account, then the terminal; what a Host says that starts none.
  ...[['nine-login', '', 'mcode'], ['nine-login-zcode', '', 'zcode'],
    ['nine-login-chosen', '', 'mcode', 'China account'], ['nine-login-open', '', 'mcode', 'China account', true], ['nine-login-zcode-open', '', 'zcode', 'Z.ai', true], ['nine-login-saved', '', 'mcode', 'Leave it to MiniMax Code', true],
    ['nine-login-slow', '&login=slow', 'mcode', 'China account', true], ['nine-login-older', '&login=older', 'mcode', 'China account', true], ['nine-login-older-zcode', '&login=older', 'zcode', 'BigModel', true],
    ['nine-login-refused', '&login=refused', 'zcode', 'Z.ai', true], ['nine-login-failed', '&login=failed', 'mcode', 'Global account', true], ['nine-login-broken', '&login=broken', 'mcode', 'Global account', true],
  ].map(([id, login, agent, account, start]) => ({ id, surface: 'Settings › Agents & Usage', query: `&nine=out${login}`, keepMouse: true,
    steps: [settings('agents'), click(`agent-row-nine-${agent}`), click('agent-tab-home'), click('agent-login'), pause(300), ...(account ? [text(account)] : []), ...(start ? [click('agent-login-start'), pause(600)] : [])] })),
  { id: 'nine-guide', surface: 'Getting Started guide', query: '&nine=out&guide=1', steps: [scope('bots'), pause(1200)], viewport: { width: 1440, height: 1100 } },
  { id: 'nine-guide-in', surface: 'Getting Started guide', query: '&nine=in&guide=1', steps: [scope('bots'), pause(1200)], viewport: { width: 1440, height: 1100 } },
  { id: 'nine-guide-narrow', surface: 'Getting Started guide', query: '&nine=out&guide=1', steps: [scope('bots'), pause(1200)], viewport: { width: 760, height: 1100 } },
  { id: 'nine-new-bot', surface: 'New assistant', query: '&nine=in&panels=1', keepMouse: true, steps: [scope('bots'), click('bots8-add-row'), pause(400), click('new-assistant-agent'), pause(400)] },
  { ...MB, id: 'menubar-nine', query: '&menubar=nine', note: 'v0.8.6: tokens of the new Agents; four report no usage and offer no refresh.' },
  { ...MB, id: 'menubar-nine-end', query: '&menubar=nine', steps: [scrollTo('[aria-label="Accounts without quota data"]')] },

  // v0.8.2 WS-7: final acceptance fixes (Settings search, the IM keys in Shortcuts).
  { id: 'ws7-search-run-bots', surface: 'Command palette ⌘K', query: '', keepMouse: true, steps: [palette, type('run bots'), pause(300)], note: 'WS-7: Settings search finds Run bots in the Agents page header.' },
  { id: 'ws7-search-theme', surface: 'Command palette ⌘K', query: '', keepMouse: true, steps: [palette, type('theme'), pause(300)], note: 'WS-7: the Appearance entries in the 0.8.2 words; theme stays an alias.' },
  { id: 'ws7-shortcuts-im', surface: 'Settings › General › Shortcuts', query: '', steps: [settings('shortcuts'), scrollSettingsTo('settings8-shortcuts-conversations')], note: 'WS-7: the fixed IM keys in their own card under Conversations.' },

  // First run, sign-in, dialogs
  { id: 'getting-started', surface: 'Getting Started guide', query: '&agents=seed&guide=1', steps: [scope('bots'), pause(800)] },
  { id: 'where-things-moved', surface: 'Where things moved sheet', query: '&moved=1', steps: [pause(600)] },
  { id: 'login', surface: 'Login view', query: '&auth=signedout', ready: 'form', steps: [] },
  // v0.8.4 WS-B1: New session from the Bots header after a visit to Settings
  // left a bot page in front (the bug: the old chat came back over the new page).
  { id: 'b1-bots-new-session', surface: 'Bots & Sessions sidebar, bot page, Task drawer', query: '&panels=1&agents=seed', keepMouse: true,
    steps: [cartSession, botPageClick, settings('general'), scope('bots'), waitFor('bot-page'), click('bots8-new'), click('ctx-new-session'), pause(900)],
    note: 'WS-B1: the New session page is in front (base: the remembered chat reopened over it).' },
  { id: 'dialog-delete-agent', surface: 'Unsaved changes, delete confirms, workspace dialog', query: '&agents=seed', keepMouse: true, steps: [settings('agents'), click('agent-row-ag-codex'), click('agent-more'), text('Delete…')] },

  // v0.8.3 WS-3: the menubar panel (harness/menubar.html, seeds in menubar-seed.ts)
  // at its real width; the shot is the panel at its preferred height (max 640).
  ...MENUBAR_SCENES,

  // Skins preview scenes (default skin) without a closer build surface yet
  { id: 'skins-im', surface: 'IM sidebar, DM, channel, thread pane', query: IM, steps: [channel('build'), openThread], mockup: 'skins#im' },
  { id: 'skins-bots', surface: 'Bots & Sessions sidebar, bot page, Task drawer', query: '', keepMouse: true, steps: [botPage, click('bot-title-menu')], mockup: 'skins#bots' },
  { id: 'skins-dialog', surface: 'Unsaved changes, delete confirms, workspace dialog', query: '&agents=seed', keepMouse: true, steps: [settings('agents'), click('agent-row-ag-codex'), click('agent-more'), text('Delete…')], mockup: 'skins#dialog' },
  { id: 'skins-empty', surface: 'Empty main ("No open tabs")', query: '', steps: [scope('bots')], mockup: 'skins#empty' },
];

/** Scenes that are not skipped, optionally filtered by id prefixes. */
export function selectScenes(only = []) {
  return SCENES.filter(scene => !scene.skip && (only.length === 0 || only.some(prefix => scene.id === prefix || scene.id.startsWith(prefix))));
}

/** Throws on duplicate ids or malformed entries, so a bad line fails fast. */
export function validateScenes() {
  const seen = new Set();
  for (const scene of SCENES) {
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(scene.id ?? '')) throw new Error(`Bad scene id: ${scene.id}`);
    if (seen.has(scene.id)) throw new Error(`Duplicate scene id: ${scene.id}`);
    seen.add(scene.id);
    if (!scene.surface) throw new Error(`Scene ${scene.id} has no surface`);
    if (scene.mockup && !/^[a-z0-9-]+#[a-z0-9-]+$/.test(scene.mockup)) throw new Error(`Scene ${scene.id}: mockup must be "<file>#<state>"`);
    if (!scene.skip && !Array.isArray(scene.steps)) throw new Error(`Scene ${scene.id} has no steps array`);
  }
}
