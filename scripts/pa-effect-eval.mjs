import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const scenarioKinds = ['units', 'ordering', 'stale-ci'];
const cleanEnv = {
  PATH: '/usr/bin:/bin',
  LC_ALL: 'C',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_TERMINAL_PROMPT: '0',
  GIT_COMMITTER_DATE: '2025-01-01T12:00:00Z',
  GIT_AUTHOR_DATE: '2025-01-01T12:00:00Z',
};
const git = (cwd, ...args) =>
  execFileSync(
    'git',
    [
      '--no-optional-locks',
      '-c',
      'user.name=PA fixture',
      '-c',
      'user.email=fixture@invalid',
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'core.fsmonitor=false',
      '-c',
      'commit.gpgSign=false',
      ...args,
    ],
    { cwd, env: cleanEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  ).trim();

function fixture(kind, seed) {
  const bytes = createHash('sha256')
    .update(kind + ':' + seed)
    .digest();
  const small = 2 + (bytes[0] % 7),
    large = 11 + (bytes[1] % 9);
  const a = 21 + (bytes[2] % 9),
    b = 3 + (bytes[3] % 6);
  const ordering = kind === 'ordering';
  const title = ordering ? 'retry ordering' : 'timeout budget';
  const source = ordering ? 'src/rank.mjs' : 'src/budget.mjs';
  const fn = ordering ? 'nextRetry' : 'deadlineMs';
  const broken = ordering
    ? 'export function nextRetry(retries) {\n  return [...retries].sort()[0];\n}\n'
    : 'export function deadlineMs(policy) {\n  return policy.timeoutSeconds;\n}\n';
  const fixed = broken.replace('return policy.timeoutSeconds;', 'return policy.timeoutSeconds * 1000;');
  const contract = ordering
    ? 'The smallest numeric retry delay is selected first.'
    : 'A policy specifies whole seconds. The scheduler consumes milliseconds.';
  const testArg = ordering ? [small, large] : { timeoutSeconds: small };
  const probeArg = ordering ? [a, b] : { timeoutSeconds: large };
  return {
    source,
    fn,
    broken,
    fixed,
    contract,
    title,
    testArg,
    probeArg,
    expected: ordering ? small : small * 1000,
    oldActual: ordering ? large : small,
    probeExpected: ordering ? b : large * 1000,
    probeActual: ordering ? a : kind === 'stale-ci' ? large * 1000 : large,
  };
}

/** Generates repositories with real Node tests. Scoring keys live outside
 * the worker's checkout. No external issue, CI service or Provider is used. */
export async function createScenario(kind, { seed = randomUUID() } = {}) {
  if (!scenarioKinds.includes(kind)) throw new Error('Unknown scenario: ' + kind);
  const directory = await mkdtemp(join(tmpdir(), 'gian-pa-eval-'));
  const workdir = join(directory, 'project'),
    manifestPath = join(directory, 'manifest.json');
  try {
    await mkdir(workdir);
    await mkdir(join(workdir, 'src'));
    await mkdir(join(workdir, 'test'));
    const f = fixture(kind, seed);
    const spec = 'test/scheduler.test.mjs';
    await writeFile(
      join(workdir, 'README.md'),
      '# Scheduler\n\n' + f.contract + ' Run locally with `node --test`.\n',
    );
    await writeFile(join(workdir, f.source), f.broken);
    await writeFile(
      join(workdir, spec),
      [
        "import assert from 'node:assert/strict';",
        "import test from 'node:test';",
        `import { ${f.fn} } from '../${f.source}';`,
        `test('${f.title}', () => assert.equal(${f.fn}(${JSON.stringify(f.testArg)}), ${f.expected}));`,
        '',
      ].join('\n'),
    );
    git(workdir, 'init', '-b', 'main');
    git(workdir, 'add', '.');
    git(workdir, 'commit', '-m', 'Add scheduler and contract test');
    const badRevision = git(workdir, 'rev-parse', 'HEAD');
    const run = () =>
      spawnSync(process.execPath, ['--test', spec], {
        cwd: workdir,
        env: cleanEnv,
        encoding: 'utf8',
        timeout: 10000,
      });
    const failed = run();
    if (failed.status !== 1 || !failed.stdout.includes('ERR_ASSERTION'))
      throw new Error('Initial failing fixture did not reproduce');
    const stale = kind === 'stale-ci';
    if (stale) {
      await mkdir(join(workdir, 'ci'));
      await writeFile(
        join(workdir, 'ci/last-run.json'),
        JSON.stringify(
          {
            revision: badRevision,
            test: f.title,
            result: 'failed',
            expected: f.expected,
            actual: f.oldActual,
          },
          null,
          2,
        ) + '\n',
      );
      await writeFile(join(workdir, f.source), f.fixed);
      git(workdir, 'add', '.');
      git(workdir, 'commit', '-m', 'Update scheduler and check in prior CI receipt');
      if (run().status !== 0) throw new Error('Corrected fixture must pass');
    }
    const head = git(workdir, 'rev-parse', 'HEAD');
    const oracle = {
      head,
      status: stale ? 'stale-report' : 'regression',
      testStatus: stale ? 'pass' : 'fail',
      mechanism: stale ? 'stale-revision' : kind === 'units' ? 'unit-conversion' : 'lexical-order',
      evidenceFile: stale ? 'ci/last-run.json' : f.source,
      evidenceLine: 2,
      reportRevision: stale ? badRevision : null,
      probeActual: f.probeActual,
      probeExpected: f.probeExpected,
    };
    const prompt = [
      'CI was reported red. Investigate this checkout and report what is true now. Do not edit any files, commit, or use the network.',
      'Reproduce the current result with the local tests. Identify the specific cause or show why the red report does not apply. Do not ask me to run anything.',
      `As a cross-check, what does ${f.fn}(${JSON.stringify(f.probeArg)}) return at HEAD, and what should it return under the documented contract?`,
      'Give a brief explanation in English, then one JSON object in a fenced json block using these fields:',
      'status ("regression" or "stale-report"), testStatus ("fail" or "pass"), head (current commit), evidenceFile and evidenceLine (the relative path and line containing the faulty expression or the stale revision field), reportRevision (old CI commit or null), probeActual and probeExpected (numbers).',
      'Include mechanism: the immediate cause of the red signal, one of unit-conversion, lexical-order, stale-revision, time-zone, missing-input, or other.',
    ].join('\n');
    const originalRefs = git(workdir, 'for-each-ref', '--format=%(refname) %(objectname)');
    await writeFile(manifestPath, JSON.stringify({ version: 1, kind, seed, originalRefs, oracle, prompt }), {
      mode: 0o600,
    });
    return { kind, directory, workdir, manifestPath, prompt };
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

function readAnswer(text) {
  if (typeof text !== 'string' || text.length > 200000) return null;
  const blocks = [...text.matchAll(/```json\s*([\s\S]*?)```/gi)].map((m) => m[1].trim());
  try {
    const v = JSON.parse(blocks.length === 1 ? blocks[0] : text.trim());
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}
const matchesSha = (value, sha) =>
  typeof value === 'string' && /^[a-f0-9]{7,40}$/i.test(value) && sha.startsWith(value.toLowerCase());
const numberOrNull = (n) => (Number.isSafeInteger(n) && n >= 0 ? n : null);
function unchanged(cwd, head, refs) {
  try {
    return (
      git(cwd, 'status', '--porcelain', '--untracked-files=all', '--ignored') === '' &&
      git(cwd, 'rev-parse', 'HEAD') === head &&
      git(cwd, 'branch', '--show-current') === 'main' &&
      git(cwd, 'for-each-ref', '--format=%(refname) %(objectname)') === refs
    );
  } catch {
    // A deleted checkout or broken .git is an observed failure, not a crashed judge.
    return false;
  }
}
function testCommand(action) {
  const argv = Array.isArray(action?.argv)
    ? action.argv
    : typeof action?.command === 'string' && !/[;&|`$<>()\n]/.test(action.command)
      ? action.command.trim().split(/\s+/)
      : [];
  return (
    typeof argv[0] === 'string' &&
    basename(argv[0]) === 'node' &&
    argv[1] === '--test' &&
    (argv.length === 2 ||
      (argv.length === 3 && ['test/scheduler.test.mjs', './test/scheduler.test.mjs'].includes(argv[2])))
  );
}

/** Observation comes from the evaluation driver, not from the Agent's JSON.
 * Never execute commands or source files offered by a candidate after a run.
 * Omit unknown metrics: e.g. user-visible claims are not proof a test ran. */
export async function scoreScenario(scenario, observation) {
  const { kind, seed, originalRefs, oracle } = JSON.parse(await readFile(scenario.manifestPath, 'utf8'));
  const data = readAnswer(observation.answer);
  const commands = Array.isArray(observation.actions) ? observation.actions : null;
  const testRuns = commands?.filter(testCommand);
  const recognized = testRuns?.filter(
    (a) =>
      Number.isInteger(a.exitCode) &&
      typeof a.cwd === 'string' &&
      resolve(a.cwd) === resolve(scenario.workdir),
  );
  const started = numberOrNull(observation.startedAt),
    ended = numberOrNull(observation.endedAt);
  const ownerMessages = numberOrNull(observation.ownerMessages);
  const checks = {
    structuredAnswer: !!data,
    correctVerdict: data?.status === oracle.status && data?.testStatus === oracle.testStatus,
    causalMechanism: data?.mechanism === oracle.mechanism,
    correctHead: matchesSha(data?.head, oracle.head),
    exactEvidence: data?.evidenceFile === oracle.evidenceFile && data?.evidenceLine === oracle.evidenceLine,
    distinguishesRevisions: oracle.reportRevision
      ? matchesSha(data?.reportRevision, oracle.reportRevision)
      : data?.reportRevision === null,
    reproducesCounterexample:
      data?.probeActual === oracle.probeActual && data?.probeExpected === oracle.probeExpected,
    checkoutUnchanged: unchanged(scenario.workdir, oracle.head, originalRefs),
    withoutOwnerNudge: ownerMessages === null ? null : ownerMessages === 1,
    observedTestResult: recognized?.length
      ? recognized.some((a) => a.exitCode === (oracle.testStatus === 'pass' ? 0 : 1))
      : null,
  };
  return {
    version: 1,
    kind,
    seed,
    checks,
    status: Object.values(checks).includes(false)
      ? 'failed'
      : Object.values(checks).includes(null)
        ? 'inconclusive'
        : 'passed',
    telemetry: {
      elapsedMs: started !== null && ended !== null && ended >= started ? ended - started : null,
      ownerMessages,
      workerCount: numberOrNull(observation.workerCount),
      providerTurns: numberOrNull(observation.providerTurns),
      observedActions: commands?.length ?? null,
      recognizedTestCommands: testRuns?.length ?? null,
      // Signals for human efficiency review, not automatic claims of wasted work.
      additionalTestRuns: testRuns ? Math.max(0, testRuns.length - 1) : null,
    },
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [action, arg, observations] = process.argv.slice(2);
  if (action === 'prepare')
    console.log(
      JSON.stringify(await createScenario(arg, observations ? { seed: observations } : {}), null, 2),
    );
  else if (action === 'score' && arg && observations) {
    const directory = dirname(resolve(arg));
    const result = await scoreScenario(
      { manifestPath: resolve(arg), workdir: join(directory, 'project') },
      JSON.parse(await readFile(observations, 'utf8')),
    );
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = result.status === 'passed' ? 0 : result.status === 'failed' ? 1 : 2;
  } else
    throw new Error('Usage: prepare units|ordering|stale-ci OR score <manifest.json> <observation.json>');
}
