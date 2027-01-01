// v0.8.8: a terminal that comes from another window, or whose connection was
// gone, draws what the Host has kept of it, and then what comes live. None of it
// is lost or twice (components/terminal-wire.ts).
import { beforeEach, describe, expect, it } from 'vitest';
import type { ServerToClientMessage } from '@gian/shared';
import { makeWorkbenchWire, missedOutput, setTerminalDrawing, terminalDrawing, terminalLeaves, type DrawnSize } from '../src/components/terminal-wire.js';
import type { GianWs } from '../src/ws.js';

const packed = (text: string) => Buffer.from(text, 'latin1').toString('base64');
let count = 0;

function terminal(id = `term-${count += 1}`) {
  let hear = (_message: ServerToClientMessage) => {}, state = (_state: string) => {};
  const sent: string[] = [], drawn: Array<string | { replay: string; alive: boolean; sizes: Array<[number, number, number]> }> = [];
  const wire = makeWorkbenchWire({
    send: (message: { type: string }) => { sent.push(message.type); },
    onMessage: (listener: typeof hear) => { hear = listener; return () => {}; },
    onState: (listener: typeof state) => { state = listener; listener('open'); return () => {}; },
    getState: () => 'open',
  } as unknown as GianWs, id);
  const text = (bytes: Uint8Array) => Buffer.from(bytes).toString('latin1');
  wire.subscribe({
    onChunk: bytes => { drawn.push(text(bytes)); },
    onReplay: (said, { alive }, sizes: DrawnSize[]) => { drawn.push({ replay: text(said), alive, sizes: sizes.map(({ cols, rows, until }) => [cols, rows, until]) }); },
  });
  return {
    id, wire, sent, drawn,
    says: (...texts: string[]) => { for (const each of texts) hear({ type: 'term:output', term_id: id, data: packed(each) } as ServerToClientMessage); },
    replay: (...texts: string[]) => { hear({ type: 'term:replay', term_id: id, chunks: texts.map(packed), alive: true, code: null, signal: null } as ServerToClientMessage); },
    reconnected: () => { state('connecting'); state('open'); },
  };
}

describe('what a replay hasn’t got', () => {
  it.each([
    ['nothing came meanwhile', ['a', 'b'], [], [], null],
    ['it was packed after all of that', ['a', 'b', 'c'], ['b', 'c'], [], null],
    ['before all of that', ['a', 'b'], ['c', 'd'], ['c', 'd'], null],
    ['in the middle of it', ['a', 'b', 'c'], ['b', 'c', 'd', 'e'], ['d', 'e'], null],
    ['the same words over and over', ['x', 'x', 'x'], ['x', 'x', 'y'], ['y'], null],
    ['it has one more, which is still to come', ['a', 'b', 'c'], ['b'], [], 'c'],
    ['it is empty', [], ['a'], ['a'], null],
  ])('%s', (_name, replay, live, missed, twice) => {
    expect(missedOutput(replay, live)).toEqual({ missed, twice });
  });
});

describe('a terminal that draws what was said before', () => {
  let term: ReturnType<typeof terminal>;
  beforeEach(() => { term = terminal(); });

  it('holds what comes live until then, and draws it behind that', () => {
    term.wire.requestReplay();
    term.says('b', 'c', 'd');
    expect(term.drawn).toEqual([]);
    term.replay('a', 'b', 'c');
    term.says('e');
    expect(term.drawn).toMatchObject([{ replay: 'abcd', alive: true }, 'e']);
  });

  it('once, also when its last words come again', () => {
    term.wire.requestReplay();
    term.says('b');
    term.replay('a', 'b', 'c');
    term.says('c', 'c', 'd');
    expect(term.drawn).toMatchObject([{ replay: 'abc' }, 'c', 'd']);
  });

  it('after the connection was gone, too', () => {
    term.says('a');
    term.reconnected();
    expect(term.sent).toEqual(['term:replay-request']);
    term.says('c');
    term.replay('a', 'b', 'c');
    expect(term.drawn).toMatchObject(['a', { replay: 'abc' }]);
  });

  it('each part as large as it was then', () => {
    term.wire.sendResize(80, 24);
    term.says('12345');
    term.wire.sendResize(120, 40);
    term.wire.sendResize(100, 30);
    term.says('678');
    term.wire.requestReplay();
    term.replay('12345', '678');
    expect(term.drawn.at(-1)).toMatchObject({ sizes: [[80, 24, 5], [100, 30, 8]] });
  });

  it('and so in the window it comes to', () => {
    term.wire.sendResize(80, 24);
    term.says('12345');
    term.wire.sendResize(120, 40);
    const there = terminal();
    setTerminalDrawing(there.id, structuredClone(terminalDrawing(term.id)));
    there.wire.requestReplay();
    there.replay('12345', '678');
    expect(there.drawn).toEqual([{ replay: '12345678', alive: true, sizes: [[80, 24, 5], [120, 40, 8]] }]);
    // The next one goes on from here.
    there.says('9');
    expect(terminalDrawing(there.id).said).toBe(9);
  });

  it('and forgets none of them for sizes at which it said nothing', () => {
    for (let cols = 80; cols < 280; cols += 1) { term.wire.sendResize(cols, 24); if (cols === 80) term.says('12345'); }
    term.says('678');
    term.wire.requestReplay();
    term.replay('12345', '678');
    expect(term.drawn.at(-1)).toMatchObject({ sizes: [[80, 24, 5], [279, 24, 8]] });
    for (let cols = 80; cols < 280; cols += 1) { term.wire.sendResize(cols, 24); term.says('.'); }
    expect(terminalDrawing(term.id).sizes).toHaveLength(100);
  });

  it('also if this is all that a shell said which began again', () => {
    setTerminalDrawing(term.id, { said: 500, sizes: [[80, 24, 0]] });
    term.wire.requestReplay();
    term.replay('12345');
    expect([term.drawn.at(-1), terminalDrawing(term.id).said]).toEqual([{ replay: '12345', alive: true, sizes: [[80, 24, 5]] }, 5]);
  });

  it('of which the Host has only the last MiB', () => {
    const kept = 1024 * 1024;
    setTerminalDrawing(term.id, { said: kept + 100, sizes: [[80, 24, 0], [100, 30, 50], [120, 40, 200]] });
    term.wire.requestReplay();
    term.replay('x'.repeat(kept));
    expect(term.drawn.at(-1)).toMatchObject({ sizes: [[100, 30, 100], [120, 40, kept]] });
  });
});

it('a terminal that leaves this window gives no more answers: the other window’s does', () => {
  const term = terminal();
  const type = () => { term.wire.sendInput(new Uint8Array([65])); };
  terminalLeaves(term.id, true);
  type();
  expect(term.sent).toEqual([]);
  terminalLeaves(term.id, false);
  type();
  expect(term.sent).toEqual(['term:input']);
});
