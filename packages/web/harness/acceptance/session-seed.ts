/**
 * `&talk=all` (v0.8.5): "Refactor the cart store" has one of everything a
 * session can show: two days, long words, steps, code, three tables, a diff, the "New" line and a request that waits.
 * With `&talk=long` the same day comes twenty times. What the harness measures
 * the column with: check-chat-column.mjs.
 * With `&talk=bubbles` one of everything a bubble can hold, and with
 * `&talk=side` the side chat of `&panels=1` has a short talk too: the same check.
 */
export const TALK_NEW = 'talk-new';

const WORDS = 'The totals were wrong because two places added the discount: the store when a line changed, and the page before it was drawn. ';
const table = (columns: number, words: string) => [
  `| ${Array.from({ length: columns }, (_, i) => `Column ${i + 1}`).join(' | ')} |`, `| ${Array.from({ length: columns }, () => '---').join(' | ')} |`,
  ...Array.from({ length: 3 }, (_, r) => `| ${Array.from({ length: columns }, (_c, i) => (i === 0 ? `Row ${r + 1}` : words)).join(' | ')} |`)].join('\n');

export function talkEvents(sessionId: string, times = 1): unknown[] {
  const day = 86_400_000, start = Date.parse('2026-12-13T09:00:00.000Z');
  const rows: unknown[] = [];
  let turn = 0;
  const put = (id: string, event: string, ts: number, data: object, key?: string) => rows.push({ id: key ?? `talk-${turn}-${id}`, session_id: sessionId, turn, call_id: `${id}-${turn}`, event, ts, data });
  const say = (ts: number, ask: string, answer: string, steps = false, key?: string) => {
    turn += 1;
    put('u', 'user_message', ts, { text: ask });
    if (steps) {
      put('r', 'reasoning', ts + 5_000, { itemId: `r-${turn}`, text: 'The reducer has to keep the order of the lines.' });
      put('c', 'command_execution', ts + 20_000, { itemId: `c-${turn}`, command: 'pnpm --filter web test -- cart --reporter=verbose', status: 'completed', exitCode: 0, output: '46 tests passed' });
      put('f', 'file_change', ts + 40_000, { itemId: `f-${turn}`, files: [{ path: 'src/cart/reducer.ts', added: 84, removed: 0 }, { path: 'src/cart/store.ts', added: 3, removed: 41 }] });
    }
    put('a', 'assistant_text', ts + 60_000, { text: answer, itemId: `a-${turn}` }, key);
    put('e', 'turn_completed', ts + 61_000, {});
  };
  for (let round = 0; round < times; round += 1) {
    const at = start + round * 600_000;
    say(at, 'Move the cart lines into one store, please.', `${WORDS.repeat(4)}\n\n${WORDS}`, true);
    say(at + day, 'How do the old and the new one compare?', `Side by side:\n\n${table(7, 'keeps the order of its lines')}\n\nAnd the short form:\n\n${table(3, 'same')}`);
    say(at + day + 120_000, 'Just the table.', table(7, 'keeps the order of its lines'), false, round === times - 1 ? TALK_NEW : undefined);
    say(at + day + 240_000, 'Show me the reducer.', `Here it is, with \`total\` counted once:\n\n\`\`\`ts\nexport const cartReducer = (state: CartState, action: CartAction): CartState => action.type === 'line' ? { ...state, lines: put(state.lines, action.line), total: sum(put(state.lines, action.line)) } : state;\n\`\`\`\n\n1. ${WORDS}\n2. Done.`, true);
  }
  turn += 1;
  put('u', 'user_message', start + day + 360_000 + times * 600_000, { text: 'Push it.' });
  put('q', 'approval_requested', start + day + 365_000 + times * 600_000, { approvalId: 'talk-push', category: 'command', title: 'git push origin cart-store', subject: 'git push origin cart-store', scopeOptions: ['once'], risk: 'medium' });
  return rows;
}

const picture = (width: number, height: number): string => {
  const canvas = Object.assign(document.createElement('canvas'), { width, height }), pen = canvas.getContext('2d')!;
  pen.fillStyle = '#d9e4ea'; pen.fillRect(0, 0, width, height);
  pen.fillStyle = '#7d9bab'; pen.fillRect(width / 4, height / 4, width / 2, height / 2);
  return canvas.toDataURL('image/png');
};

export function bubbleEvents(sessionId: string): unknown[] {
  const start = Date.parse('2026-12-14T09:00:00.000Z');
  const rows: unknown[] = [];
  let turn = 0, at = start;
  const put = (id: string, event: string, data: object, call = `${id}-${turn}`) => rows.push({ id: `bubble-${turn}-${rows.length}`, session_id: sessionId, turn, call_id: call, event, ts: at += 4_000, data });
  const ask = (text: string, more: object = {}) => { turn += 1; at += 420_000; put('u', 'user_message', { text, ...more }); };
  const says = (text: string, id = 'a') => put(id, 'assistant_text', { text, itemId: `${id}-${turn}` });
  const works = (id = 'c') => put(id, 'command_execution', { itemId: `${id}-${turn}`, command: 'pnpm --filter web test -- cart', status: 'completed', exitCode: 0, output: '46 tests passed' });
  const ends = (state?: string) => put('e', 'turn_completed', state ? { status: state } : {});

  ask('Move the cart lines into one store.');
  says('I look at both callers first.', 'a1'); works('c1');
  says('The page and the store each add the discount. I take it out of the page.', 'a2'); works('c2');
  says(`Both use one store now.\n\n- It keeps the **order** of its lines\n- \`total\` is counted once\n\n> A line that is taken out comes back in its place.`, 'a3'); ends();

  ask('One more thing'); at += 20_000;
  put('u2', 'user_message', { text: 'the total must be right after a reload, too' }); at += 20_000;
  put('u3', 'user_message', { text: 'and please keep the names of the tests' });
  says('It is, and they are the same.'); ends();

  ask('Please look at **these three**:\n\n1. the [open pull request](https://example.test/pull/12)\n2. `src/cart/store.ts`\n3. what @Dana wrote: \n\n> The totals jump when a line goes.\n\nThen tell me what is left.');
  says('Only the third is left.'); works(); ends();
  ask('/Users/owner/Code/acme-web/packages/checkout/src/features/cart/summary/components/discounts/CartSummaryDiscountLineWithAVeryLongNameThatNeverEnds.tsx');
  says('That file is gone since the last merge.'); ends();
  ask(`This is the reducer as it was:\n\n\`\`\`ts\nexport const cartReducer = (state: CartState, action: CartAction): CartState => action.type === 'line' ? { ...state, lines: put(state.lines, action.line), total: sum(put(state.lines, action.line)) } : state;\n\`\`\``);
  says('Thanks. It adds the line twice.'); ends();
  ask(`Compare with last week:\n\n${table(7, 'keeps the order of its lines')}`);
  says(table(7, 'keeps the order of its lines')); ends();
  ask('Which of the two is right?', { attachments: [
    { name: 'before.png', mime: 'image/png', url: picture(640, 360), size: 48_200 }, { name: 'after.png', mime: 'image/png', url: picture(360, 480), size: 51_900 },
    { name: 'totals-2026-12.csv', mime: 'text/csv', url: 'data:text/csv,a', size: 12_400 }] });
  says('The second one.'); ends();
  ask('', { attachments: [{ name: 'cart-notes.md', mime: 'text/markdown', url: 'data:text/markdown,a', size: 2_100 }] });
  says('I read the notes.'); ends();
  ask('Put these in order "store.ts" and "assets"', {
    context_items: [{ id: 'ctx-file', type: 'file', name: 'store.ts', path: 'src/cart/store.ts' }, { id: 'ctx-folder', type: 'folder', name: 'assets', path: '/Users/owner/Code/acme-web/assets' }],
    composer_document: { version: 1, segments: [{ type: 'text', text: 'Put these in order: ' }, { type: 'reference', id: 'ctx-file', referenceType: 'context', label: 'store.ts', kind: 'file' }, { type: 'text', text: ' and ' }, { type: 'reference', id: 'ctx-folder', referenceType: 'context', label: 'assets' }] } });
  says('Done, both.'); ends();
  ask('Is this the folder?', { context_items: [{ id: 'ctx-old', type: 'folder', name: 'assets', path: '/Users/owner/Code/acme-web/assets' }] });
  says('Yes.'); ends();
  ask(Array.from({ length: 200 }, (_, i) => `2026-12-14 09:${String(i % 60).padStart(2, '0')} line ${i + 1} of the log`).join('\n'));
  put('x', 'error', { code: 'PROVIDER_ERROR', message: 'The agent stopped answering while it ran the tests.' }); ends('failed');
  ask('Nightly check of the cart', { scheduled_task: { schedule_id: 'nightly', run_id: 'run-7', schedule_name: 'Nightly cart check' } });
  works(); says('Everything passes.'); ends();
  ask('take your time'); works(); ends('interrupted');
  ask('Fasse das bitte zusammen', { translation: { id: 'tr-1', text: 'Please sum that up', sourceLanguage: 'de', targetLanguage: 'en' } });
  says('One store, one total, 46 tests.'); works(); ends();
  return rows;
}

/** A side chat's words and events come in the form the Go Host stores them in. */
export function sideTalk(): { user_inputs: unknown[]; events: unknown[] } {
  const start = Date.parse('2026-12-08T09:30:00.000Z');
  const talk = [['Why one store, and not a hook for the page?', 'Two pages show the cart. With one store both read the same total, and only one place adds the discount.'],
    ['Then keep it, and tell me which tests read it: `cart.test.ts`, `summary.test.ts` or both?', 'Both. `summary.test.ts` reads the total, `cart.test.ts` the lines.']];
  const at = (turn: number, seconds: number) => start + turn * 120_000 + seconds * 1000;
  return {
    user_inputs: talk.map(([ask], turn) => ({ turn_id: `side-${turn}`, input: [{ type: 'text', text: ask }], created_at: new Date(at(turn, 0)).toISOString() })),
    events: talk.flatMap(([, says], turn) => [
      { type: 'message', call_id: `side-a-${turn}`, turn_id: `side-${turn}`, ts: at(turn, 8), data: { delta: false, itemId: `side-a-${turn}`, text: says } },
      { type: 'state.turn-completed', call_id: `side-${turn}`, turn_id: `side-${turn}`, ts: at(turn, 9), data: { turnId: `side-${turn}` } }]),
  };
}
