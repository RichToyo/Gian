import assert from 'node:assert/strict';
import { test } from 'node:test';
import { auditedArgs, classifyAgyArgs, descendantAgyPids, publicPairForEvaluation } from './pa-agy-guard.mjs';
import { createHash } from 'node:crypto';
test('captured facts cannot override host destination, billing control, model, or inject an unrecognized field', () => {
  const common = { repo: 'cli/cli', pr: 15190, head: 'a'.repeat(40) };
  const event = (kind, data) => ({
    kind: 'github.' + kind + '.snapshot',
    id: 'gh-' + kind + '-' + createHash('sha256').update(JSON.stringify(data)).digest('hex'),
    data,
  });
  const pair = {
    prEvent: event('pr', { ...common, state: 'closed' }),
    ciEvent: event('ci', { ...common, state: 'no-observations', failures: [] }),
  };
  assert.deepEqual(Object.keys(publicPairForEvaluation(pair)), ['prEvent', 'ciEvent']);
  for (const key of ['origin', 'modelId', 'runtimeId', 'verifyBilling', 'desktopToken', 'fetchImpl'])
    assert.throws(() => publicPairForEvaluation({ ...pair, [key]: 'untrusted' }), /invalid_public_pair/);
  assert.throws(
    () => publicPairForEvaluation({ ...pair, ciEvent: { ...pair.ciEvent, id: pair.prEvent.id } }),
    /invalid_public_envelope/,
  );
  assert.throws(
    () =>
      publicPairForEvaluation({
        ...pair,
        prEvent: event('pr', { ...pair.prEvent.data, authorization: 'bogus' }),
      }),
    /unknown_public_fact/,
  );
});
test('runtime observation follows only exact executable descendants, never another user session', () => {
  const bin = '/trusted/agy',
    rows = [
      { pid: 1, ppid: 0, comm: 'init' },
      { pid: 6, ppid: 1, comm: 'Host' },
      { pid: 7, ppid: 6, comm: 'Proxy' },
      { pid: 8, ppid: 7, comm: bin },
      { pid: 9, ppid: 1, comm: bin },
      { pid: 10, ppid: 6, comm: '/other/agy' },
    ];
  assert.deepEqual(descendantAgyPids(rows, 6, bin), [8]);
});
test('only fixed no-credit ACP or metadata commands pass the real-turn guard', () => {
  const bin = '/p/agy',
    good = [bin, ...auditedArgs].join(' ');
  assert.equal(classifyAgyArgs(good, bin), 'guarded-acp');
  assert.equal(classifyAgyArgs(bin + ' --output-format json models', bin), 'metadata');
  for (const bad of [
    bin + ' acp',
    good.replace('"useG1Credits":false', '"useG1Credits":true'),
    good + ' --login',
    '/different/agy ' + auditedArgs.join(' '),
    bin + ' --print query',
  ])
    assert.equal(classifyAgyArgs(bad, bin), 'unsafe-or-unrecognized');
});
