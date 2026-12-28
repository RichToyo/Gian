// Reusable steps for scenes.mjs. Each helper returns `async page => {}`, so a
// scene lists its steps in one line: `steps: [settings('agents'), click('…')]`.
// Add a helper here when two scenes need the same walk.

const tid = id => `[data-testid="${id}"]`;
const IM_SIDEBAR = tid('host-conversations-sidebar');

/** Waits for a selector, then clicks it. A bare id is read as a test id. */
export const click = selector => async page => {
  const sel = selector.startsWith('[') || selector.includes(' ') || selector.startsWith('.') ? selector : tid(selector);
  await page.waitForSelector(sel);
  await page.click(sel);
};
/** Clicks the first element matching a selector (no visibility wait). */
export const clickFirst = selector => async page => { await page.locator(selector).first().click(); };
export const waitFor = selector => async page => { await page.waitForSelector(selector.startsWith('[') || selector.startsWith('.') ? selector : tid(selector)); };
export const hover = selector => async page => { await page.locator(selector).first().hover(); };
/** Presses a key or chord in whatever has focus. */
export const key = combo => async page => { await page.keyboard.press(combo); };
/** Types text into whatever has focus. */
export const type = value => async page => { await page.keyboard.type(value); };
/** Focuses the page (outside any field), then opens the command palette. */
export const palette = async page => {
  await page.mouse.click(720, 5);
  await page.keyboard.press('Meta+k');
  await page.waitForTimeout(500);
};
export const pause = ms => async page => { await page.waitForTimeout(ms); };
/** Scrolls an element into view (a bare id is read as a test id). */
export const scrollTo = selector => async page => {
  const sel = selector.startsWith('[') || selector.includes(' ') || selector.startsWith('.') ? selector : tid(selector);
  await page.waitForSelector(sel);
  await page.locator(sel).first().scrollIntoViewIfNeeded();
};
export const text = (value, exact = true) => async page => { await page.getByText(value, { exact }).first().click(); };

/** The rail: `im`, `bots`, `files` or `settings`, with the sidebar open (a
 *  second click on the same item would hide it). */
export const scope = name => async page => {
  const item = tid(`topbar-scope-${name}`);
  await page.waitForSelector(item);
  if ((await page.getAttribute(item, 'aria-expanded')) !== 'true') await page.click(item);
};

/** Brings the sidebar back where the window is too small to keep it beside the
 *  page (v0.8.5): the item of the rail that is on opens it over the page. */
export const list = async page => {
  if (await page.locator(tid('ide-sidebar')).first().isVisible()) return;
  await page.locator('[data-testid^="topbar-scope-"][aria-current="page"], [data-testid^="topbar-scope-"].on').first().click();
  await page.waitForSelector(tid('ide-sidebar'));
};

/** Opens Settings from the rail, then a sidebar item (a registry key,
 *  `profile` for the profile row). */
export const settings = key => async page => {
  await scope('settings')(page);
  await page.waitForSelector(tid('settings8-nav'));
  if (key) await page.click(tid(`settings8-nav-${key}`));
  if (key) await page.waitForSelector(`${tid('settings-page')}[data-section="${key}"]`);
};

/** Opens an IM channel or DM from the sidebar and waits for its messages. */
export const channel = id => async page => {
  await page.waitForSelector(tid('topbar-scope-im'));
  await list(page);
  await click(`${IM_SIDEBAR} ${tid(`channel:${id}`)}`)(page);
  await page.waitForSelector(`${tid(`conversation-${id}`)} .cv-msg`, { timeout: 10000 });
};
/** Hovers the n-th message from the end of an open conversation. */
export const hoverMessage = (id, fromEnd = 2) => async page => {
  const rows = page.locator(`${tid(`conversation-${id}`)} .cv-msg`);
  await rows.nth(Math.max(0, (await rows.count()) - fromEnd)).hover();
};
/** Opens the first thread link in the open conversation. */
export const openThread = async page => {
  await page.locator('[data-testid^="thread-link-"]').first().click({ timeout: 6000 });
  await page.waitForSelector(tid('thread-pane'), { timeout: 6000 });
};
/** Focuses the open conversation's composer and moves to the end of its text. */
export const composer = async page => {
  await page.locator('.cv-composer [contenteditable="true"]').first().click();
  await page.keyboard.press('End');
};
/** IM utility rows above the channels: home, later, drafts; `threads` for Threads. */
export const imUtility = id => async page => {
  await page.waitForSelector(tid('topbar-scope-im'));
  await list(page);
  await click(id === 'threads' ? 'threads-entry' : `im-${id}-entry`)(page);
};

/** Bots scope, then the first bot's page. */
export const botPage = async page => {
  await scope('bots')(page);
  await page.locator('[data-testid^="bots8-bot:"][data-testid$=":open"]').first().click({ timeout: 8000 });
  await page.waitForSelector(tid('bot-page'), { timeout: 8000 });
};
/** The first bot's page from the Bots sidebar already on screen (v0.8.4 WS-B1). */
export const botPageClick = async page => {
  await page.locator('[data-testid^="bots8-bot:"][data-testid$=":open"]').first().click({ timeout: 8000 });
  await page.waitForSelector(tid('bot-page'), { timeout: 8000 });
};
/** Bots scope, then the `cart` session in the acme repo (needs `&panels=1`). */
export const cartSession = async page => {
  const row = page.locator(tid('bots8-session:cart'));
  if (!(await row.isVisible())) await scope('bots')(page);
  const repo = page.locator(`${tid('bots8-repo:acme')} > button[aria-expanded]`);
  if ((await repo.getAttribute('aria-expanded')) !== 'true') await repo.click();
  await row.click();
  await page.waitForSelector(tid('session-frame'), { timeout: 15000 });
};

/** Pins the open session's Summary as a tab beside it, from its window tab's menu. */
export const pinSummary = async page => {
  await page.locator('.wtab.on').first().click({ button: 'right' });
  await page.locator('[role="menuitem"]').filter({ hasText: 'Pin Summary in' }).first().click();
};
/** Types into a field (a bare id is read as a test id), replacing its value. */
export const fill = (selector, value) => async page => {
  const sel = selector.startsWith('[') || selector.startsWith('.') ? selector : tid(selector);
  await page.waitForSelector(sel);
  await page.fill(sel, value);
};
/** Scrolls the Settings page column so an element sits 16 px under its top
 *  (as the spec mockups do for states lower on the page). */
export const scrollSettingsTo = id => async page => {
  await page.waitForSelector(tid(id));
  await page.evaluate(target => {
    const scroller = document.querySelector('.set-main .ui-page-body');
    const element = document.querySelector(`[data-testid="${target}"]`);
    if (!scroller || !element) return;
    scroller.scrollTop += element.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 16;
  }, id);
};
