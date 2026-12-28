// The app's tooltips for a page without React (v0.8.5): the same look, the same
// waits and the same rules as packages/web/src/ui/Tooltip.tsx. A control says
// what it does in `data-tip`, its keys in `data-keys` and one more line in
// `data-note`. Which side of a bar is free, `data-tip-side` says.
const DELAY = 150;
const WARM = 300;
const GAP = 8;
const EDGE = 4;

const mac = /Mac/.test(navigator.platform);
/** "Shift+Mod+Z" as the app writes it: ⇧⌘Z, or Ctrl+Shift+Z where there is no ⌘. */
export const keyText = keys => mac
  ? keys.replace('Shift+', '⇧').replace('Mod+', '⌘')
  : keys.replace('Shift+Mod+', 'Ctrl+Shift+').replace('Mod+', 'Ctrl+');

const tip = document.createElement('div');
tip.id = 'tip';
tip.className = 'tip';
tip.role = 'tooltip';
tip.hidden = true;
document.body.append(tip);

let over = null;
let owner = null;
let timer = 0;
let leftAt = -Infinity;
let byKeyboard = false;

const line = (tag, text) => Object.assign(document.createElement(tag), { textContent: text });

export function hideTip() {
  clearTimeout(timer);
  owner?.removeAttribute('aria-describedby');
  owner = null;
  tip.hidden = true;
}

function show(next, focused) {
  hideTip();
  // A control with its menu open says no more.
  if (!next.checkVisibility() || next.getAttribute('aria-expanded') === 'true') return;
  owner = next;
  const { tip: text, keys, note, hint } = next.dataset;
  tip.replaceChildren(text);
  if (keys) tip.append(line('kbd', keyText(keys)));
  for (const more of [note, hint]) if (more) tip.append(line('small', more));
  if (focused) next.setAttribute('aria-describedby', tip.id);
  tip.hidden = false;
  const own = next.getBoundingClientRect();
  const { offsetWidth: width, offsetHeight: height } = tip;
  const [above, below] = [own.top - GAP - height, own.bottom + GAP];
  const fits = { above: above >= EDGE, below: below + height <= innerHeight - EDGE };
  const wanted = next.closest('[data-tip-side]')?.dataset.tipSide ?? 'above';
  const other = wanted === 'above' ? 'below' : 'above';
  const side = fits[wanted] || !fits[other] ? wanted : other;
  const middle = (own.left + own.right) / 2;
  const left = Math.max(EDGE, Math.min(middle - width / 2, innerWidth - width - EDGE));
  tip.dataset.side = side;
  tip.style.left = `${left}px`;
  tip.style.top = `${side === 'above' ? above : below}px`;
  tip.style.setProperty('--tip-at', `${Math.max(14, Math.min(middle - left, width - 14))}px`);
}

function wait(next, focused) {
  clearTimeout(timer);
  if (owner || performance.now() - leftAt < WARM) show(next, focused);
  else timer = setTimeout(show, DELAY, next, focused);
}

const options = { capture: true, passive: true };
document.addEventListener('pointerover', event => {
  const next = event.target.closest?.('[data-tip]') ?? null;
  if (next === over) return;
  over = next;
  if (next && event.buttons === 0) { wait(next, false); return; }
  if (owner) leftAt = performance.now();
  hideTip();
}, options);
document.addEventListener('pointerout', event => {
  if (event.relatedTarget) return;
  over = null;
  hideTip();
}, options);
document.addEventListener('pointerdown', () => { byKeyboard = false; leftAt = -Infinity; hideTip(); }, options);
document.addEventListener('keydown', () => { byKeyboard = true; leftAt = -Infinity; hideTip(); }, options);
document.addEventListener('focusin', event => {
  if (byKeyboard && event.target.matches('[data-tip]')) wait(event.target, true);
}, options);
document.addEventListener('focusout', hideTip, options);
window.addEventListener('blur', hideTip);
