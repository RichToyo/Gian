// The two pages that open without the Host: what they say, what their buttons
// do, and that they look like the app's empty and failed states (v0.8.5).
import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import type { Browser, Page } from 'playwright';
import { launchBrowser, openPage, ORIGIN } from './screenshot-page.js';

const browser: Browser | null = await launchBrowser();
const options = { skip: browser ? false : 'needs Google Chrome or Playwright Chromium' };

after(async () => { await browser?.close(); });

async function open(path: string, scheme: 'light' | 'dark' = 'light'): Promise<Page> {
  const page = await openPage(browser!, 900, 560, 1);
  await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
  await page.clock.install();
  await page.addInitScript(() => {
    const desk = { retry: [] as ((ready: unknown) => void)[], logs: 0, logsAnswer: '', status: (_: unknown) => {} };
    Object.assign(window, {
      desk,
      gianDesktop: {
        startup: { onStatus: (listener: (status: unknown) => void) => { desk.status = listener; } },
        retryConnection: () => new Promise((resolve, reject) => { desk.retry.push(answer => answer instanceof Error ? reject(answer) : resolve(answer)); }),
        openLogs: async () => { desk.logs++; return desk.logsAnswer; },
      },
    });
  });
  await page.goto(`${ORIGIN}/renderer/${path}`);
  return page;
}

const style = (page: Page, selector: string, ...names: string[]) => page.evaluate(([wanted, keys]) => {
  const css = getComputedStyle(document.querySelector(wanted as string)!);
  return (keys as string[]).map(name => css.getPropertyValue(name));
}, [selector, names] as const);

describe('the page for a Host that is away', { ...options, concurrency: true }, () => {
  it('says what happened, in its own words for each reason, with the address', async () => {
    const said = async (query: string) => {
      const page = await open(`unavailable.html${query}`);
      const words = await page.evaluate(() => ['title', 'message', 'target'].map(id => document.getElementById(id)!.textContent));
      await page.close();
      return words;
    };
    const host = 'http://host.example.test:4990';
    assert.deepEqual(await Promise.all(['', '&reason=exited', '&reason=stopped', '&reason=web&web=http://web.example.test:5173'].map(rest => said(`?host=${host}${rest}`))), [
      ['The Gian host is unavailable', 'The desktop app could not reach the background service. Gian sessions were not stopped.', host],
      ['Gian could not start', 'The background service stopped while it was starting. Open the logs to see why, then try again.', host],
      ['Gian was stopped', 'The background service was stopped from outside the app. Retry starts it again.', host],
      ['The Gian interface is unavailable', 'The host is healthy, but the desktop app could not load the interface.', 'http://web.example.test:5173'],
    ]);
  });

  it('retries once at a time and says what came of it, and opens the logs', async () => {
    const page = await open('unavailable.html');
    const answer = (value: unknown) => page.evaluate(given => { (window as any).desk.retry.at(-1)(given === 'fail' ? new Error('no') : given); }, value);
    const state = () => page.evaluate(() => [document.getElementById('status')!.textContent, (document.getElementById('retry') as HTMLButtonElement).disabled, (document.getElementById('logs') as HTMLButtonElement).disabled]);
    try {
      await page.click('#retry');
      assert.deepEqual(await state(), ['Connecting...', true, true]);
      await answer(false);
      assert.deepEqual(await state(), ['Still unavailable. Check the Gian host logs.', false, false]);
      await page.click('#retry');
      await answer('fail');
      assert.deepEqual(await state(), ['Could not retry the connection.', false, false]);
      await page.click('#logs');
      assert.deepEqual(await state(), ['', false, false]);
      await page.evaluate(() => { (window as any).desk.logsAnswer = 'no such folder'; });
      await page.click('#logs');
      assert.deepEqual(await state(), ['The log directory could not be opened.', false, false]);
      assert.equal(await page.evaluate(() => (window as any).desk.logs), 2);
    } finally {
      await page.close();
    }
  });

  it('looks like an empty state of the app, light and dark, and can be moved by its top', async () => {
    const [light, dark] = await Promise.all([open('unavailable.html'), open('unavailable.html', 'dark')]);
    try {
      for (const page of [light, dark]) {
        assert.deepEqual(await style(page, 'h1', 'font-size', 'font-weight'), ['18px', '900']);
        assert.deepEqual(await style(page, '.message', 'font-size', 'text-align'), ['15px', 'center']);
        for (const button of ['#retry', '#logs']) {
          assert.deepEqual(await style(page, button, 'height', 'border-top-left-radius', 'font-size', 'font-weight'), ['36px', '8px', '15px', '700']);
        }
        assert.equal(await page.evaluate(async () => { await document.fonts.ready; return document.fonts.check('900 18px Lato'); }), true);
        assert.equal(await page.evaluate(() => (document.querySelector('.logo') as HTMLImageElement).naturalWidth > 0), true);
        assert.deepEqual(await style(page, '.window-drag-region', 'height', 'position'), ['44px', 'fixed']);
      }
      const grounds = await Promise.all([light, dark].map(page => style(page, 'body', 'background-color')));
      assert.notDeepEqual(grounds[0], grounds[1]);
    } finally {
      await Promise.all([light.close(), dark.close()]);
    }
  });
});

describe('the start page', { ...options, concurrency: true }, () => {
  it('says what it is doing and how far it is', async () => {
    const page = await open('starting.html');
    try {
      assert.equal(await page.innerText('#detail'), 'Starting the background service…');
      assert.equal(await page.isVisible('#hint'), false);
      await page.evaluate(() => (window as any).desk.status({ step: 2, total: 5, detail: 'Preparing the bundled agents', elapsedMs: 100 }));
      assert.equal(await page.innerText('#detail'), 'Preparing the bundled agents · 2 of 5');
      assert.equal(await page.evaluate(() => document.getElementById('bar')!.style.width), '40%');
      assert.equal(await page.isVisible('#hint'), true);
    } finally {
      await page.close();
    }
  });

  it('explains a long first start after a while, and offers the logs when it takes much longer', async () => {
    const page = await open('starting.html');
    try {
      await page.clock.runFor(5_000);
      assert.deepEqual([await page.isVisible('#hint'), await page.isVisible('#logs')], [false, false]);
      await page.clock.runFor(3_000);
      assert.deepEqual([await page.isVisible('#hint'), await page.isVisible('#logs')], [true, false]);
      await page.clock.runFor(40_000);
      assert.equal(await page.isVisible('#logs'), true);
      await page.click('#logs');
      assert.equal(await page.evaluate(() => (window as any).desk.logs), 1);
    } finally {
      await page.close();
    }
  });
});
