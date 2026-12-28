// The overlay's bar of tools in a real page: it must fit every display and
// selection, stay off the selection where there is room, and every control must
// be reachable and named without a pointer.
import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import type { Browser } from 'playwright';
import { encodePng, launchBrowser, OverlayPage } from './screenshot-page.js';

const browser: Browser | null = await launchBrowser();
const options = { skip: browser ? false : 'needs Google Chrome or Playwright Chromium' };

after(async () => { await browser?.close(); });

const open = (width: number, height: number) =>
  OverlayPage.open(browser!, encodePng(width, height, () => [40, 60, 80]), { width, height, scale: 1 });

type Box = { left: number; top: number; right: number; bottom: number };
const apart = (a: Box, b: Box) => a.left >= b.right || a.right <= b.left || a.top >= b.bottom || a.bottom <= b.top;

/** The bar, the menu of the tool in use, and what is wrong with their controls. */
const measure = (overlay: OverlayPage) => overlay.page.evaluate(() => {
  const toolbar = document.getElementById('toolbar')!;
  const menu = document.getElementById('options')!;
  const box = (element: HTMLElement) => {
    const { left, top, right, bottom } = element.getBoundingClientRect();
    return { left, top, right, bottom };
  };
  const controls = [...toolbar.querySelectorAll<HTMLElement>('button, label')].filter(control => control.checkVisibility());
  const middle = (control: HTMLElement) => {
    const { x, y, width, height } = control.getBoundingClientRect();
    return [x + width / 2, y + height / 2] as const;
  };
  return {
    bar: box(toolbar),
    menu: menu.checkVisibility() ? box(menu) : null,
    scrolls: [toolbar, menu].some(({ scrollHeight, clientHeight, scrollWidth, clientWidth }) => scrollHeight > clientHeight || scrollWidth > clientWidth),
    rows: new Set(controls.filter(control => !menu.contains(control)).map(control => middle(control)[1])).size,
    unreachable: controls.filter(control => !control.contains(document.elementFromPoint(...middle(control)))).map(control => control.dataset.tip),
  };
});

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
            const { bar, menu, scrolls, rows, unreachable } = await measure(overlay);
            const where = `${tool} at ${x},${y}: ${JSON.stringify([bar, menu])}`;
            for (const box of menu ? [bar, menu] : [bar]) {
              assert.ok(box.left >= 8 && box.top >= 8 && box.right <= width - 8 && box.bottom <= height - 8, where);
            }
            assert.equal(!!menu, tool !== 'v', where);
            assert.ok(!menu || apart(menu, bar), where);
            // The display is large enough for both beside a selection this small.
            const selection = { left: x, top: y, right: x + 20, bottom: y + 20 };
            if (height > 300) assert.ok(apart(bar, selection) && (!menu || apart(menu, selection)), `on the selection: ${where}`);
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

  it('is as high as the bar over a message, with buttons and signs of its size', async () => {
    const overlay = await open(700, 420);
    try {
      await overlay.drag(100, 60, 500, 260);
      await overlay.press('r');
      const sizes = await overlay.page.evaluate(() => {
        const size = (selector: string) => {
          const { width, height } = document.querySelector(selector)!.getBoundingClientRect();
          return [width, height];
        };
        const { borderRadius } = getComputedStyle(document.getElementById('toolbar')!);
        return { bar: size('#toolbar')[1], menu: size('#options')[1], borderRadius, button: size('[data-tool="rect"]'), sign: size('[data-tool="rect"] svg') };
      });
      assert.deepEqual(sizes, { bar: 40, menu: 40, borderRadius: '12px', button: [32, 32], sign: [18, 18] });
    } finally {
      await overlay.close();
    }
  });

  it('opens the menu of a tool with it, shuts it when drawing starts, and says the color meanwhile', async () => {
    const overlay = await open(700, 420);
    const { page } = overlay;
    const rect = '[data-tool="rect"]';
    const state = async () => [await page.isVisible('#options'), await page.getAttribute(rect, 'aria-expanded')];
    const mark = () => page.evaluate(selector => getComputedStyle(document.querySelector(selector)!, '::after').backgroundColor, rect);
    try {
      await overlay.drag(100, 60, 500, 260);
      assert.deepEqual(await state(), [false, null]);
      await page.click(rect);
      assert.deepEqual(await state(), [true, 'true']);
      assert.equal(await mark(), 'rgb(255, 77, 79)');
      // Several choices in a row, then the picture.
      await page.click('[data-width="4"]');
      await page.click('[data-color="#3895ff"]');
      assert.deepEqual(await state(), [true, 'true']);
      await overlay.drag(150, 100, 250, 150);
      assert.deepEqual(await state(), [false, 'false']);
      assert.equal(await mark(), 'rgb(56, 149, 255)');
      // Its button opens and shuts it, and the tool stays in use.
      await page.click(rect);
      assert.deepEqual(await state(), [true, 'true']);
      await page.click(rect);
      assert.deepEqual(await state(), [false, 'false']);
      assert.equal(await page.getAttribute(rect, 'aria-pressed'), 'true');
      await overlay.press('v');
      assert.deepEqual(await state(), [false, null]);
    } finally {
      await overlay.close();
    }
  });

  it('gives every control a tooltip and a name, and every advertised shortcut works', async () => {
    const overlay = await open(700, 420);
    const { page } = overlay;
    try {
      await overlay.drag(100, 60, 500, 260);
      const controls = await page.evaluate(() => [...document.querySelectorAll<HTMLButtonElement>('#toolbar button, #toolbar label')].map(button => ({
        tip: button.dataset.tip,
        keys: button.dataset.keys,
        name: button.getAttribute('aria-label') ?? button.querySelector('input')?.getAttribute('aria-label') ?? button.textContent!.trim(),
        tool: button.dataset.tool ?? '',
        native: button.title,
      })));
      assert.equal(controls.length, 18 + 3 + 2 + 4 + 9);
      for (const { tip, name, native } of controls) assert.ok(tip && name && !native, `${tip} / ${name} / ${native}`);
      for (const { keys, tool } of controls.filter(({ tool }) => tool)) {
        for (const key of keys!.split(', ')) {
          await overlay.press(key.toLowerCase());
          assert.equal(await page.getAttribute(`[data-tool="${tool}"]`, 'aria-pressed'), 'true', `${key} for ${tool}`);
        }
      }
      assert.deepEqual(controls.filter(({ keys, tool }) => keys && !tool).map(({ name, keys }) => `${name}: ${keys}`), [
        'Undo: Mod+Z', 'Redo: Shift+Mod+Z', 'Delete selected: Delete',
        'Save PNG: Mod+S', 'Pin to desktop: Mod+P', 'Copy: Mod+C', 'Cancel: Esc', 'Confirm: Enter',
        'Mosaic: M', 'Blur: B',
      ]);
    } finally {
      await overlay.close();
    }
  });

  it('shows the app\'s tooltip after a short rest, at once on the next control, and never over the open menu', async () => {
    const overlay = await open(700, 420);
    const { page } = overlay;
    const tip = page.locator('#tip');
    const rest = (selector: string) => page.hover(selector);
    try {
      await page.evaluate(() => {
        const log: number[] = [];
        Object.assign(window, { shows: log });
        document.addEventListener('pointerover', () => { (window as any).entered = performance.now(); }, true);
        new MutationObserver(() => {
          if (!document.getElementById('tip')!.hidden) log.push(performance.now() - (window as any).entered);
        }).observe(document.getElementById('tip')!, { attributeFilter: ['hidden'] });
      });
      await overlay.drag(100, 60, 500, 260);
      await rest('#undo-button');
      await tip.waitFor();
      assert.equal(await tip.innerText(), /Mac/.test(await page.evaluate(() => navigator.platform)) ? 'Undo⌘Z' : 'UndoCtrl+Z');
      const [waited] = await page.evaluate(() => (window as any).shows as number[]);
      assert.ok(waited! >= 145, `after ${waited} ms`);
      // From one control to the next there is no second wait.
      await rest('#pin-button');
      assert.match(await tip.innerText(), /^Pin to desktop.*\nClose a pin with Esc or a double-click$/);
      const { left, top, right, bottom } = (await tip.boundingBox().then(box => box && { left: box.x, top: box.y, right: box.x + box.width, bottom: box.y + box.height }))!;
      assert.ok(left >= 4 && top >= 4 && right <= 696 && bottom <= 416);
      // A click takes it away, and so does a key.
      await page.mouse.down();
      assert.equal(await tip.isVisible(), false);
      await page.mouse.move(300, 20);
      await page.mouse.up();
      await rest('[data-tool="fill"]');
      await tip.waitFor();
      assert.match(await tip.innerText(), /Hides what is below it$/);
      await overlay.press('r');
      assert.equal(await tip.isVisible(), false);
      // With the menu open, the bar's tooltips are on its other side.
      await rest('[data-tool="fill"]');
      await rest('[data-tool="line"]');
      await tip.waitFor();
      const { menu, bar } = await measure(overlay);
      const box = (await tip.boundingBox())!;
      const over = { left: box.x, top: box.y, right: box.x + box.width, bottom: box.y + box.height };
      assert.ok(apart(over, menu!) && apart(over, bar), JSON.stringify([over, menu, bar]));
      await rest('[data-color="#30d080"]');
      const color = (await tip.boundingBox())!;
      assert.equal(await tip.innerText(), 'Green');
      assert.ok(color.y >= menu!.bottom, 'beyond the menu');
      // The tool in use has its menu open and says no more.
      await rest('[data-tool="rect"]');
      await page.waitForTimeout(250);
      assert.equal(await tip.isVisible(), false);
    } finally {
      await overlay.close();
    }
  });

  it('names the safer tool on the mosaic and blur buttons', async () => {
    const overlay = await open(700, 420);
    const { page } = overlay;
    try {
      await overlay.drag(100, 60, 500, 260);
      await overlay.press('m');
      for (const name of ['Mosaic', 'Blur']) {
        await page.hover(`[data-cover="${name.toLowerCase()}"]`);
        await page.waitForFunction(text => document.getElementById('tip')!.textContent!.startsWith(text) && !document.getElementById('tip')!.hidden, name);
        assert.equal(await page.innerText('#tip'), `${name}${name[0]}\nTo hide a secret, use the filled rectangle (F).`);
      }
    } finally {
      await overlay.close();
    }
  });

  it('reaches the stamp, fill, cover and pin controls with Tab and works them with Space', async () => {
    const overlay = await open(700, 420);
    const { page } = overlay;
    const focus = async (selector: string, most = 40) => {
      for (let i = 0; i < most; i++) {
        await overlay.press('Tab');
        if (await page.evaluate(wanted => document.activeElement!.matches(wanted), selector)) return;
      }
      assert.fail(`${selector} cannot be reached with Tab`);
    };
    try {
      await overlay.drag(100, 60, 500, 260);
      await focus('[data-tool="cover"]');
      await page.locator('#tip').waitFor();
      assert.equal(await page.getAttribute('[data-tool="cover"]', 'aria-describedby'), 'tip');
      await overlay.press('Space');
      // The menu follows its button: three sizes, then what to cover with.
      await focus('[data-cover="blur"]', 5);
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
      assert.equal(await page.getAttribute('#delete-selected', 'aria-label'), 'Delete selected stamp');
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
