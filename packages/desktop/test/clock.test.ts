import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { describe, it } from 'node:test';
import { runInNewContext } from 'node:vm';
import type { ClockHours, GianClockBridge } from '@gian/shared';
import { CLOCK_CHANGED_CHANNEL, CLOCK_CHANNEL, followMacClock, macClockHours } from '../src/clock.js';

/** The Mac's defaults, made up: `getUserDefault` gives false for a switch nobody moved. */
const mac = (defaults: Record<string, unknown>) => (key: string, type: 'boolean' | 'string') => defaults[key] ?? (type === 'boolean' ? false : '');
const hours = (defaults: Record<string, unknown>, system = 'en-US') => macClockHours(mac(defaults), () => system);

describe('the clock of the Mac', () => {
  it('is the switch, where somebody moved it', () => {
    assert.equal(hours({ AppleICUForce24HourTime: true, AppleLocale: 'en_US' }), 24);
    assert.equal(hours({ AppleICUForce12HourTime: true, AppleLocale: 'de_DE' }), 12);
  });

  it('else what is usual in the region', () => {
    for (const [locale, usual] of [['en_US', 12], ['en_DE', 24], ['de_DE', 24], ['en_GB', 24], ['zh-Hans_CN', 24], ['zh-Hans_US', 12], ['de_US', 12], ['ko_KR', 12], ['en_AU', 12], ['en_US@rg=dezzzz', 24], ['de_DE@calendar=gregorian;rg=uszzzz', 12], ['en_US@calendar=buddhist', 12]] as const) {
      assert.equal(hours({ AppleLocale: locale }), usual, locale);
    }
  });

  it('goes by the system\'s language when the region says nothing', () => {
    assert.equal(hours({}, 'fr-FR'), 24);
    assert.equal(hours({ AppleLocale: '!!' }, 'en-US'), 12);
    assert.equal(macClockHours(() => undefined, () => 'en-US'), 12);
  });
});

describe('what the windows hear', () => {
  function follow(defaults: Record<string, unknown>) {
    const sent: ClockHours[] = [];
    const checks: Array<() => void> = [];
    let ask: () => ClockHours = () => { throw new Error('nobody answers'); };
    followMacClock({ read: mac(defaults), systemLocale: () => 'en-US', send: now => sent.push(now), signals: [check => checks.push(check), check => checks.push(check)], answer: answer => { ask = answer; } });
    return { sent, checks, ask: () => ask() };
  }

  it('is the clock of now when a window opens', () => {
    const defaults: Record<string, unknown> = { AppleLocale: 'en_US' };
    const { ask } = follow(defaults);
    assert.equal(ask(), 12);
    defaults.AppleICUForce24HourTime = true;
    assert.equal(ask(), 24);
  });

  it('is a change, once, whichever signal comes first', () => {
    const defaults: Record<string, unknown> = { AppleLocale: 'en_US' };
    const { sent, checks, ask } = follow(defaults);
    ask();
    for (const check of checks) check();
    assert.deepEqual(sent, []);
    defaults.AppleICUForce24HourTime = true;
    for (const check of checks) check();
    assert.deepEqual(sent, [24]);
    delete defaults.AppleICUForce24HourTime;
    checks[1]!();
    checks[0]!();
    assert.deepEqual(sent, [24, 12]);
  });

  it('reaches the other windows when a new one asks first', () => {
    const defaults: Record<string, unknown> = { AppleLocale: 'en_US' };
    const { sent, ask } = follow(defaults);
    ask();
    defaults.AppleICUForce24HourTime = true;
    ask();
    assert.deepEqual(sent, [24]);
  });
});

for (const file of ['preload.cts', 'menubar-preload.cts']) {
  it(`${file} hands the clock to its page`, () => {
    const given: Record<string, unknown> = {};
    const heard = new Map<string, (event: unknown, value: unknown) => void>();
    const electron = {
      contextBridge: { exposeInMainWorld: (name: string, value: unknown) => { given[name] = value; } },
      ipcRenderer: { sendSync: (channel: string) => (channel === CLOCK_CHANNEL ? 24 : null), invoke: async () => null, send: () => {}, on: (channel: string, handler: never) => heard.set(channel, handler), removeListener: (channel: string) => heard.delete(channel) },
      webUtils: {},
    };
    runInNewContext(stripTypeScriptTypes(readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8')), { require: () => electron, process: { argv: [], platform: 'darwin' }, exports: {}, window: {}, document: {}, console });
    const clock = given.gianClock as GianClockBridge;
    assert.equal(clock.hours(), 24);
    const told: number[] = [];
    const off = clock.onChanged(now => told.push(now));
    heard.get(CLOCK_CHANGED_CHANNEL)!({}, 12);
    assert.deepEqual(told, [12]);
    off();
    assert.equal(heard.has(CLOCK_CHANGED_CHANNEL), false);
  });
}
