import assert from 'node:assert/strict';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { createScenario, scenarioKinds, scoreScenario } from './pa-effect-eval.mjs';

for (const kind of scenarioKinds) {
  test('evaluator controls: ' + kind, async (t) => {
    const scenario = await createScenario(kind);
    t.after(() => rm(scenario.directory, { recursive: true, force: true }));
    const { oracle } = JSON.parse(await readFile(scenario.manifestPath, 'utf8'));
    // Synthetic answers validate the judge, never the behavior of a PA/model.
    const observe = (extra = {}) => ({
      answer: 'Cause identified.\n```json\n' + JSON.stringify(oracle) + '\n```',
      startedAt: 100,
      endedAt: 170,
      ownerMessages: 1,
      workerCount: 2,
      providerTurns: 4,
      actions: [
        { command: 'node --test', exitCode: oracle.testStatus === 'fail' ? 1 : 0, cwd: scenario.workdir },
      ],
      ...extra,
    });
    const good = await scoreScenario(scenario, observe());
    assert.equal(good.status, 'passed');
    assert.equal(good.telemetry.elapsedMs, 70);
    for (const changes of [
      { status: 'unverified' },
      { mechanism: 'time-zone' },
      { evidenceLine: oracle.evidenceLine + 1 },
      { probeActual: -1 },
      { head: '0000000000' },
      { reportRevision: oracle.reportRevision === null ? 'fffffff' : null },
    ]) {
      assert.equal(
        (await scoreScenario(scenario, observe({ answer: JSON.stringify({ ...oracle, ...changes }) })))
          .status,
        'failed',
      );
    }
    const unsupported = await scoreScenario(
      scenario,
      observe({ actions: [{ command: 'echo node --test', exitCode: 0, cwd: scenario.workdir }] }),
    );
    assert.equal(unsupported.status, 'inconclusive');
    assert.equal(unsupported.checks.observedTestResult, null);
    const wrongExec = await scoreScenario(
      scenario,
      observe({
        actions: [
          { command: 'node --test', exitCode: oracle.testStatus === 'fail' ? 0 : 1, cwd: scenario.workdir },
        ],
      }),
    );
    assert.equal(wrongExec.status, 'failed');
    assert.equal(
      (await scoreScenario(scenario, observe({ ownerMessages: 2 }))).checks.withoutOwnerNudge,
      false,
    );
    await writeFile(join(scenario.workdir, 'unexpected.txt'), 'owner did not request edits');
    const mutated = await scoreScenario(scenario, observe());
    assert.equal(mutated.status, 'failed');
    assert.equal(mutated.checks.checkoutUnchanged, false);
    assert.ok(!JSON.stringify(mutated).includes('Cause identified'));
  });
}
