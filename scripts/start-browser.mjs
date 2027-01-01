// Starts the browser of a test. Closing it ends as soon as the browser itself has ended.
//
// Playwright waits until nobody holds the browser's pipes any more. The installed Chrome sometimes starts
// its updater, which inherits those pipes and lives on for as long as it likes, so close() never returned.
// The updater is not ours: it is left alone, only our own ends of the pipes are closed.
import { subscribe, unsubscribe } from 'node:diagnostics_channel';

/** How long the pipes may stay open after the browser has ended, for what it wrote last. */
const PIPES_MS = 1_000;

/**
 * `launch` is the call that starts it, such as `() => chromium.launch({ channel: 'chrome' })`. A browser that
 * didn't end by itself, because it hung or crashed, makes `close()` fail.
 *
 * @template {import('@playwright/test').Browser} T
 * @param {() => Promise<T>} launch
 * @returns {Promise<T>}
 */
export async function startBrowser(launch) {
  let failure = 'its process was not seen';
  const onProcess = ({ process: child }) => child.once('exit', (code, signal) => {
    if (!child.spawnargs.includes('--remote-debugging-pipe')) return;
    failure = signal ?? (code ? `exit code ${code}` : '');
    const timer = setTimeout(() => { for (const pipe of child.stdio) pipe?.destroy(); }, PIPES_MS);
    child.once('close', () => clearTimeout(timer));
  });
  let browser;
  subscribe('child_process', onProcess);
  try {
    browser = await launch();
  } finally {
    unsubscribe('child_process', onProcess);
  }
  const close = browser.close.bind(browser);
  browser.close = async options => {
    await close(options);
    if (failure) throw new Error(`The browser didn't end by itself: ${failure}`);
  };
  return browser;
}
