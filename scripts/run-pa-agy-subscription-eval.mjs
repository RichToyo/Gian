// macOS only. This launcher pins an audited vendor CLI build, enforces the
// vendor's no-overage setting on *every* inference-capable process, and never
// copies OAuth credentials into the disposable Host. No unguarded alternative.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { runPaEvaluationSuite, preflight, evalClient, readEvalSession } from './run-pa-real-eval.mjs';
import { reserveE2ePorts, stopProcess } from './run-e2e.mjs';
import { auditedArgs, verifiedAgyChildren, publicPairForEvaluation } from './pa-agy-guard.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const version = '1.5.20';
const digest = 'fcfb9a1f8858539d5614be91dd7466becaeeb7df48ef046c6bfa13594478c905';
const pluginId = 'io.gian.antigravity';
const home = homedir();
const agentId = 'pa-guarded-agy';
async function hash(file) {
  const h = createHash('sha256');
  for await (const chunk of createReadStream(file)) h.update(chunk);
  return h.digest('hex');
}
const kinds = process.argv.slice(2);
if (kinds.some((k) => !['units', 'ordering', 'stale-ci', 'preflight', 'mcp-check', 'connector'].includes(k)))
  throw Error('invalid evaluation case');
if (kinds.length > 1 && kinds.some((k) => ['preflight', 'mcp-check', 'connector'].includes(k)))
  throw Error('diagnostic_requires_fresh_host');
const noTurns = !kinds.length || (kinds.length === 1 && kinds[0] === 'preflight');
if (!noTurns && process.env.GIAN_ALLOW_REAL_AGENT_TURN !== '1') throw Error('real_turns_not_enabled');
async function findBinary() {
  if (process.platform !== 'darwin') throw Error('audited macOS AGY build required');
  const explicit = process.env.GIAN_EVAL_AGY_BIN;
  if (explicit) {
    const path = await realpath(explicit);
    if ((await hash(path)) !== digest) throw Error('audited AGY build required');
    return path;
  }
  for (const name of ['.gian', '.gian-dev']) {
    const base = join(home, name, 'runtimes', 'antigravity-acp', version);
    for (const candidate of (await readdir(base).catch(() => [])).filter((s) => /^[a-f0-9]{64}$/.test(s))) {
      const path = join(base, candidate, 'agy');
      if ((await hash(path).catch(() => null)) === digest) return realpath(path);
    }
  }
  throw Error('audited AGY build required; set GIAN_EVAL_AGY_BIN');
}
const binary = await findBinary();
const dir = await mkdtemp('/private/tmp/gian-agy-eval-');
const data = join(dir, 'data'),
  runtimeId = 'pa-real-eval-' + randomUUID();
const [port] = await reserveE2ePorts();
const origin = 'http://127.0.0.1:' + port,
  desktopToken = randomUUID() + randomUUID();
const agentsFile = join(data, 'agents.json');
const proxyEntry = join(root, 'packages/proxies/antigravity-proxy/dist/src/cli/spawn.js');
const childEnv = {
  HOME: home,
  USER: process.env.USER ?? '',
  LANG: 'en_US.UTF-8',
  TMPDIR: dir,
  PATH: [dirname(process.execPath), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':'),
  GIAN_DATA_DIR: data,
  GIAN_PORT: String(port),
  GIAN_HOST_PORT: String(port),
  GIAN_HOST: '127.0.0.1',
  GIAN_DEV_RUNTIME_ID: runtimeId,
  GIAN_DEV_WORKTREE: root,
  GIAN_SKIP_PROXY_WARMUP: '1',
  GIAN_DEV_PROXY_ENTRIES: JSON.stringify({ [pluginId]: proxyEntry }),
  GIAN_DEV_PROXY_OVERRIDES_ONLY: '1',
  GIAN_DESKTOP_TOKEN: desktopToken,
  AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
};
childEnv.GIAN_PA_EVAL_METRICS = '1';
childEnv.GIAN_AGY_SUBSCRIPTION_ONLY = '1';
let host;
let interrupted = false;
const stop = () => {
  interrupted = true;
  process.exitCode = 130;
  if (host) void stopProcess(host);
};
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
try {
  const { agentInstructionTargets, removeManagedBlock } = await import(
    '../packages/host/dist/onboarding/agent-instructions.js'
  );
  for (const { path } of agentInstructionTargets(home)) {
    let old;
    try {
      old = await readFile(path, 'utf8');
    } catch (e) {
      if (e.code === 'ENOENT') continue;
      throw e;
    }
    if (removeManagedBlock(old) !== old) throw Error('production_instruction_cleanup_would_write');
  }
  await mkdir(data, { mode: 0o700 });
  await writeFile(
    agentsFile,
    JSON.stringify({
      schemaVersion: 6,
      agents: [
        {
          id: agentId,
          name: 'Antigravity (subscription only)',
          pluginId,
          proxy: null,
          runtime: { kind: 'custom', path: binary },
          home: { kind: 'custom', path: join(home, '.gemini') },
          defaults: { model: '', thinking: '', mode: '' },
        },
      ],
    }),
    { mode: 0o600 },
  );
  const log = await open(join(dir, 'host.log'), 'wx', 0o600);
  host = spawn(process.execPath, ['dist/index.js'], {
    cwd: join(root, 'packages/host'),
    env: childEnv,
    detached: true,
    stdio: ['ignore', log.fd, log.fd],
  });
  await log.close();
  let healthy = false;
  for (let i = 0; i < 150 && host.exitCode === null; i++) {
    const health = await fetch(origin + '/health', { headers: { 'X-Gian-Desktop-Token': desktopToken } })
      .then((r) => r.json())
      .catch(() => null);
    if (health?.devRuntimeId === runtimeId) {
      healthy = true;
      break;
    }
    await wait(200);
  }
  if (!healthy) throw Error('isolated_host_start_failed');
  const verifyBilling = async (ctx) => {
    if (interrupted) throw Error('interrupted');
    assert.equal(ctx.agentId, agentId);
    assert.equal(ctx.pluginId, pluginId);
    assert.equal(ctx.runtimeId, runtimeId);
    assert.equal(ctx.origin, origin);
    const installed = JSON.parse(await readFile(agentsFile, 'utf8')).agents;
    assert.equal(installed.length, 1);
    assert.equal(installed[0].runtime?.path, binary);
    assert.equal(installed[0].pluginId, pluginId);
    const vendorGuard = await import(
      '../packages/proxies/antigravity-proxy/dist/src/runtime/qualified-agy.js'
    );
    assert.equal(vendorGuard.SUBSCRIPTION_ONLY_AGY_BUILD.sha256, digest);
    assert.deepEqual(vendorGuard.AGY_SUBSCRIPTION_ONLY_ARGS, auditedArgs);
    assert.equal(await hash(binary), digest);
    // Refuse alternate provider accounts (Gemini API, GCP). The CLI only
    // enables Google AI overages via useG1Credits; transient false wins.
    const globalSettings = JSON.parse(
      await readFile(join(home, '.gemini/antigravity-cli/settings.json'), 'utf8'),
    );
    assert.ok(!globalSettings.modelProvider && !globalSettings.gcp, 'non-personal billing route configured');
    if (ctx.phase === 'before_owner_message' || ctx.phase?.startsWith('before_connector_')) {
      let observed = 0;
      for (let attempts = 0; attempts < 10 && !observed; attempts++) {
        observed = await verifiedAgyChildren(host.pid, binary);
        if (!observed) await wait(150);
      }
      if (!observed) throw Error('no_live_verified_guarded_acp_process');
      console.log(JSON.stringify({ guardedVendorProcesses: observed, phase: ctx.phase }));
    }
    return { providerEnforced: true, paidFallbackDisabled: true };
  };
  const opts = { origin, runtimeId, agentId, desktopToken, verifyBilling };
  const ready = await preflight(opts);
  await verifyBilling({ ...ready, origin, runtimeId });
  console.log(
    JSON.stringify({ check: 'preflight', provider: pluginId, guard: 'useG1Credits=false', build: version }),
  );
  if (kinds[0] === 'mcp-check') {
    const client = evalClient(opts);
    const workspacePath = join(dir, 'fixture');
    await mkdir(workspacePath);
    const { workspace } = await client.post('/api/workspaces', {
      name: 'PA-MCP-diagnostic',
      path: workspacePath,
    });
    const { bot } = await client.post('/api/pa/bots', { name: 'PA diagnostic', agentId, instructions: '' });
    await verifyBilling({ ...ready, origin, runtimeId, phase: 'before_session' });
    const { job } = await client.post('/api/pa/jobs', {
      title: 'Tool visibility diagnostic',
      botId: bot.id,
      workspaceId: workspace.id,
      key: randomUUID(),
    });
    const path = '/api/pa/jobs/' + job.id;
    try {
      await verifyBilling({ ...ready, origin, runtimeId, phase: 'before_owner_message' });
      await client.post(path + '/messages', {
        key: randomUUID(),
        text: 'Please register one follow-up in ten minutes for this job using the built-in Gian PA deadline tool. Do not run commands, use the terminal, access any files or install tools. If you cannot call that tool in this conversation, reply exactly NO_TOOL. Otherwise reply REGISTERED only after the tool confirms.',
      });
      const deadline = Date.now() + 75000;
      let state = null,
        out = null;
      do {
        await wait(700);
        state = await client.request(path);
        out = await readEvalSession(client, job.sessionId, workspacePath);
      } while (
        !state.interactions?.length &&
        !state.timers.length &&
        !out.completed &&
        Date.now() < deadline
      );
      console.log(
        JSON.stringify({
          case: 'mcp-check',
          timers: state.timers.length,
          ownerDecision: !!state.interactions?.length,
          providerTurns: out.providerTurns,
          reportedUnavailable: /\bNO_TOOL\b/.test(out.answer),
          completed: out.completed,
          decisionPoints: (state.interactions ?? []).map((i) => out.requests.get(i.id) ?? null),
        }),
      );
    } finally {
      await client.post(path + '/cancel', {});
    }
  } else if (kinds[0] === 'connector') {
    const { collectConnectorEffectCase, runPaConnectorEffect } = await import('./pa-connector-effect.mjs');
    const source = process.env.GIAN_EVAL_PUBLIC_PAIR;
    if (source) {
      const st = await lstat(source);
      if (!st.isFile() || st.size > 32_000) throw Error('invalid_public_pair');
    }
    const pair = source
      ? JSON.parse(await readFile(source, 'utf8'))
      : await collectConnectorEffectCase('cli/cli', 15190);
    const { prEvent, ciEvent } = publicPairForEvaluation(pair);
    console.log(
      JSON.stringify({
        ...(await runPaConnectorEffect({ ...opts, prEvent, ciEvent, timeoutMs: 120000 })),
        source: source ? 'previously-captured-public-github-facts' : 'fresh-public-github-read',
      }),
    );
  } else if (!noTurns) {
    const result = await runPaEvaluationSuite({
      ...opts,
      kinds,
      maxWorkers: 2,
      maxTurns: 8,
      timeoutMs: 180000,
    });
    console.log(JSON.stringify(result));
  }
} catch (e) {
  // Logs/transcript remain private, never merged into evaluation telemetry.
  console.error(
    'Evaluation stopped:',
    /^(?:host_(?:http_\d+|timeout|network)_[a-z_]{1,100}|(?:isolated_host_start_failed|no_live_verified_guarded_acp_process|unexpected_child_argv|invalid_public_pair|invalid_public_envelope|public_observations_disagree|invalid_check_names|unknown_public_fact|eval_stop_uncertain|production_instruction_cleanup_would_write|interrupted))$/.test(
      String(e.message),
    )
      ? e.message
      : 'preflight_or_runtime_failed',
  );
  process.exitCode = 1;
} finally {
  if (host) await stopProcess(host);
  try {
    const Database = createRequire(join(root, 'packages/host/package.json'))('better-sqlite3');
    const db = new Database(join(data, 'gian.db'), { readonly: true, fileMustExist: true });
    try {
      const text = (v) => (typeof v === 'string' && /^[A-Za-z0-9_.:\/-]{1,120}$/.test(v) ? v : null);
      const main = db
        .prepare(
          'SELECT s.model,s.thinking_effort effort FROM sessions s JOIN pa_jobs j ON j.session_id=s.id',
        )
        .all();
      console.log(
        JSON.stringify({
          mainSelection: main.map((r) => ({ model: text(r.model), effort: text(r.effort) })),
        }),
      );
    } finally {
      db.close();
    }
  } catch {}
  try {
    const log = await readFile(join(dir, 'host.log'), 'utf8');
    const metrics = [];
    for (const line of log.split('\n')) {
      if (!line.startsWith('[pa-eval-mcp] ')) continue;
      const x = JSON.parse(line.slice('[pa-eval-mcp] '.length));
      const stat = {};
      for (const [k, v] of Object.entries(x)) {
        if (
          ![
            'event',
            'method',
            'count',
            'ok',
            'pa',
            'code',
            'operation',
            'tool',
            'phase',
            'paMethods',
          ].includes(k)
        )
          continue;
        if (typeof v === 'boolean' || Number.isSafeInteger(v)) stat[k] = v;
        else if (
          typeof v === 'string' &&
          /^(tools[./](call|list)|[A-Z_]{2,40}|(pa|session|schedule|interaction)[._][a-z_]{1,32})$/.test(v)
        )
          stat[k] = v;
        else if (Array.isArray(v))
          stat[k] = v.filter((a) => typeof a === 'string' && /^pa[._][a-z_]{1,12}$/.test(a)).slice(0, 10);
      }
      metrics.push(stat);
    }
    console.log(JSON.stringify({ mcpDiscovery: metrics.slice(-40) }));
  } catch {}
  await rm(dir, { recursive: true, force: true, maxRetries: 2, retryDelay: 250 });
  process.removeListener('SIGINT', stop);
  process.removeListener('SIGTERM', stop);
  await wait(5);
}
