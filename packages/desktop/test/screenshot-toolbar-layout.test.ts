// The overlay's toolbar in a real page: it must fit every display and selection,
// and every control must be reachable and named without a pointer.
import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import type { Browser } from 'playwright';
import { encodePng, launchBrowser, OverlayPage } from './screenshot-page.js';

const browser: Browser | null = await launchBrowser();
const options = { skip: browser ? false : 'needs Google Chrome or Playwright Chromium' };

after(async () => { await browser?.close(); });

const open = (width: number, height: number) =>
  OverlayPage.open(browser!, encodePng(width, height, () => [40, 60, 80]), { width, height, scale: 1 });

describe('screenshot toolbar layout', { ...options, concurrency: true }, () => {
  for (const [width, height] of [[1280, 720], [620, 400], [480, 320], [320, 240]] as const) {
    it(`fits a ${width} x ${height} display around a tiny selection in the middle and every corner`, async () => {
      const overlay = await open(width, height);
      try {
        const [right, bottom] = [width - 21, height - 21];
        for (const [x, y] of [[width / 2, height / 2], [1, 1], [right, 1], [1, bottom], [right, bottom]] as const) {
          await overlay.refresh();
          await overlay.drag(x, y, x + 20, y + 20);
          for (const tool of ['v', 'r', 'm', 'f', 't', 'n']) {
            await overlay.press(tool);
            const { bar, scrolls, rows, unreachable } = await overlay.page.evaluate(() => {
              const toolbar = document.getElementById('toolbar')!;
              const { left, top, right, bottom } = toolbar.getBoundingClientRect();
              const controls = [...toolbar.querySelectorAll<HTMLElement>('button, label')].filter(control => control.offsetParent);
              const middle = (control: HTMLElement) => {
                const box = control.getBoundingClientRect();
                return [box.x + box.width / 2, box.y + box.height / 2] as const;
              };
              return {
                bar: { left, top, right, bottom },
                scrolls: toolbar.scrollHeight > toolbar.clientHeight || toolbar.scrollWidth > toolbar.clientWidth,
                rows: new Set(controls.filter(control => control.closest('.tools')).map(control => middle(control)[1])).size,
                unreachable: controls.filter(control => !control.contains(document.elementFromPoint(...middle(control)))).map(control => control.title),
              };
            });
            const where = `${tool} at ${x},${y}: ${JSON.stringify(bar)}`;
            assert.ok(bar.left >= 8 && bar.top >= 8 && bar.right <= width - 8 && bar.bottom <= height - 8, where);
            assert.equal(scrolls, false, where);
            assert.deepEqual(unreachable, [], where);
            assert.equal(rows, width > 600 ? 1 : 2, where);
          }
        }
      } finally {
        await overlay.close();
      }
    });
  }

  it('gives every control a tooltip and a name, and every advertised shortcut works', async () => {
    const overlay = await open(700, 420);
    const { page } = overlay;
    try {
      await overlay.drag(100, 60, 500, 260);
      const controls = await page.evaluate(() => [...document.querySelectorAll<HTMLButtonElement>('#toolbar button')].map(button => ({
        title: button.title,
        name: button.getAttribute('aria-label') ?? button.textContent!.trim(),
        tool: button.dataset.tool ?? '',
      })));
      for (const { title, name } of controls) assert.ok(title && name, `${title} / ${name}`);
      for (const { title, tool } of controls.filter(({ tool }) => tool)) {
        for (const key of /\((.+)\)$/.exec(title)![1]!.split(', ')) {
          await overlay.press(key.toLowerCase());
          assert.equal(await page.getAttribute(`[data-tool="${tool}"]`, 'aria-pressed'), 'true', `${key} for ${tool}`);
        }
      }
      assert.deepEqual(controls.filter(({ title }) => title.includes('Cmd+P')).map(({ name }) => name), ['Pin to desktop']);
    } finally {
      await overlay.close();
    }
  });

  it('names the safer tool on the mosaic and blur buttons', async () => {
    const overlay = await open(700, 420);
    try {
      const titles = await overlay.page.evaluate(() => [...document.querySelectorAll<HTMLElement>('[data-cover]')].map(button => button.title));
      assert.deepEqual(titles, ['Mosaic (M)', 'Blur (B)'].map(name => `${name}. To hide a secret, use the filled rectangle (F).`));
    } finally {
      await overlay.close();
    }
  });

  it('reaches the stamp, fill, cover and pin controls with Tab and works them with Space', async () => {
    const overlay = await open(700, 420);
    const { page } = overlay;
    const focus = async (selector: string) => {
      for (let i = 0; i < 40; i++) {
        await overlay.press('Tab');
        if (await page.evaluate(wanted => document.activeElement!.matches(wanted), selector)) return;
      }
      assert.fail(`${selector} cannot be reached with Tab`);
    };
    try {
      await overlay.drag(100, 60, 500, 260);
      await focus('[data-tool="cover"]');
      await overlay.press('Space');
      await focus('[data-cover="blur"]');
      await overlay.press('Space');
      assert.equal(await page.getAttribute('[data-cover="blur"]', 'aria-pressed'), 'true');
      assert.equal(await page.getAttribute('[data-cover="mosaic"]', 'aria-pressed'), 'false');
      await focus('[data-tool="fill"]');
      await overlay.press('Space');
      await overlay.drag(300, 100, 340, 140);
      await focus('#delete-selected');
      assert.equal(await page.getAttribute('#delete-selected', 'aria-label'), 'Delete selected rectangle');
      await overlay.press('Space');
      assert.equal(await page.isDisabled('#delete-selected'), true);
      await focus('[data-tool="stamp"]');
      await overlay.press('Space');
      await overlay.click([200, 150]);
      await focus('#delete-selected');
      await overlay.press('Space');
      assert.equal(await page.isDisabled('#delete-selected'), true);
      await focus('#pin-button');
      await page.evaluate(() => { (window as any).bridge.result = 'cancelled'; });
      await overlay.press('Space');
      await page.waitForFunction(() => (window as any).bridge.completed.at(-1)?.action === 'pin');
    } finally {
      await overlay.close();
    }
  });
});
