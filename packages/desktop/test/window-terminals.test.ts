// Which window the terminals of Panel 2 belong to while no page shows them (v0.8.8).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { readTerminals, type GianTerminal } from '@gian/shared';
import { GianWindow, GianWindows } from '../src/gian-windows.js';
import { WindowTerminals } from '../src/window-terminals.js';

const shell = (id: string, front = false): GianTerminal => ({ id, name: `shell ${id}`, session: null, drawing: { said: 1, sizes: [[80, 24, 0]] }, profile: {}, ...(front ? { front: true } : {}) });
const said = (terminals: readonly GianTerminal[]) => terminals.map(({ id, front }) => `${id}${front ? '*' : ''}`).join(' ');

function app() {
  const windows = new GianWindows<string>(() => true);
  const asked: string[] = [];
  const given: GianTerminal[][] = [];
  let answers: unknown = true;
  const terminals = new WindowTerminals(windows, {
    ask: async (to, what, [list, inFront]) => { asked.push(`${to.id} ${what} ${said(list as GianTerminal[])} ${String(inFront)}`); given.push(list as GianTerminal[]); return answers; },
  });
  return {
    windows, terminals, asked, given,
    nobodyAnswers: () => { answers = null; },
    open(id: string, small = false, ...has: GianTerminal[]) {
      const gian = new GianWindow<string>(id, { isDestroyed: () => false, webContents: { isDestroyed: () => false } } as never, small);
      gian.terminals = has;
      gian.listening = true;
      windows.add(gian);
      return gian;
    },
    close(gian: GianWindow<string>) { windows.remove(gian); terminals.passOn(gian); },
  };
}

describe('the terminals of a window', () => {
  it('are its own again when its page is loaded again, until the page says itself what it has', () => {
    for (const small of [false, true]) {
      const { terminals, open, asked } = app(), gian = open('a', small, shell('t2'), shell('t1', true));
      assert.equal(said(terminals.of(gian)), 't2 t1*');
      assert.equal(said(terminals.of(gian)), 't2 t1*', 'also when it is loaded twice without a word');
      gian.terminals = [];
      assert.equal(said(terminals.of(gian)), '');
      assert.deepEqual(asked, []);
    }
  });

  it('of a main window that closes wait for the next one, as they were', () => {
    const { terminals, open, close } = app(), small = open('w1', true, shell('s1', true));
    close(open('a', false, shell('t2'), shell('t1', true)));
    assert.equal(said(terminals.of(small)), 's1*', 'a small window gets none of them');
    const next = open('b');
    assert.equal(said(terminals.of(next)), 't2 t1*');
    close(next);
    const third = open('c');
    assert.equal(said(terminals.of(third)), 't2 t1*', 'and nothing is lost when it closes before its page has said a word');
    assert.equal(said(terminals.of(third)), 't2 t1*');
  });

  it('of a small one that closes go to the main one, behind what is in front there', async () => {
    const { asked, open, close } = app();
    open('a', false, shell('t1', true));
    close(open('w1', true, shell('s1', true), shell('s2')));
    close(open('w2', true));
    assert.deepEqual(asked, ['a terminals s1 s2 false']);
  });

  it('…or wait for it while it is loading or closed, after its own', async () => {
    const { terminals, open, close, asked } = app(), main = open('a', false, shell('t1', true));
    main.listening = false;
    close(open('w1', true, shell('s1', true)));
    close(main);
    close(open('w2', true, shell('s2', true)));
    assert.deepEqual(asked, []);
    assert.equal(said(terminals.of(open('b'))), 't1* s1 s2');
  });

  it('are not lost when the page that was asked is gone, and are there once even if it had taken them', async () => {
    const { terminals, open, close, nobodyAnswers, asked } = app(), main = open('a', false, shell('t1', true));
    nobodyAnswers();
    close(open('w1', true, shell('s1'), shell('s2')));
    await new Promise(resolve => { setImmediate(resolve); });
    assert.equal(asked.length, 1);
    main.terminals = [shell('t1', true), shell('s1')];
    assert.equal(said(terminals.of(main)), 't1* s1 s2');
  });

  it('are in one window: what another one has taken by then is that one’s', () => {
    const { terminals, open, close, asked } = app(), main = open('a', false, shell('t1'), shell('t2', true));
    const small = open('w1', true, shell('t1', true));
    assert.equal(said(terminals.of(main)), 't2*', 'its page went before it let go of it');
    // A new window that never came up: the other one still has what was to go there.
    main.terminals = [shell('t2', true)];
    small.terminals = [shell('t2', true), shell('t1')];
    close(small);
    assert.deepEqual(asked, ['a terminals t1 false'], 'only what nobody else had');
  });

  it('end with the Host: none of them comes back, and a new one does', () => {
    const { terminals, open, close } = app(), main = open('a', false, shell('t1', true)), small = open('w1', true, shell('s1', true));
    close(open('w2', true, shell('s2')));
    close(main);
    terminals.hostGone();
    const next = open('b');
    assert.equal(said(terminals.of(next)) + said(terminals.of(small)), '');
    small.terminals = [shell('s1'), shell('s3', true)];
    assert.equal(said(terminals.of(small)), 's3*', 'also when the page still shows what it said');
  });
});

it('a page’s word about its terminals is looked at: each once, and in front only if it says so', () => {
  assert.equal(said(readTerminals([shell('t1'), { ...shell('t2'), front: 'yes' }, { ...shell('t1'), front: true }, shell('t3', true), { id: 't4' }])), 't1 t2 t3*');
});
