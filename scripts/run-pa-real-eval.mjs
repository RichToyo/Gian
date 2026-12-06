import { randomUUID } from 'node:crypto';
import { realpath, rm } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { createScenario, scoreScenario, scenarioKinds } from './pa-effect-eval.mjs';

const checkout = dirname(dirname(fileURLToPath(import.meta.url)));
const tokenName = /^[A-Za-z0-9_.:-]{1,128}$/;
const publicId = (value) => (typeof value === 'string' && tokenName.test(value) ? value : null);
function reject(reason) {
  throw new Error(reason);
}
function bounded(value, fallback, min, max) {
  const n = value ?? fallback;
  if (!Number.isSafeInteger(n) || n < min || n > max) reject('invalid_eval_bound');
  return n;
}
function validateOrigin(input) {
  let url;
  try {
    url = new URL(input);
  } catch {
    reject('invalid_eval_origin');
  }
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.origin !== input)
    reject('explicit_loopback_origin_required');
  return url.origin;
}
function stageOf(path) {
  const part = path.split('?')[0].split('/').filter(Boolean);
  return [
    'health',
    'agents',
    'jobs',
    'workspaces',
    'bots',
    'sessions',
    'messages',
    'events',
    'trace',
    'cancel',
    'summary',
  ].includes(part.at(-1))
    ? part.at(-1)
    : 'job_detail';
}
function hostFailure(path, response, body) {
  const code = typeof body?.error === 'string' ? body.error : body?.error?.message;
  const reason = !code
    ? 'no_detail'
    : ([
        ['workspace_not_git', /git repository|not a repository/i],
        ['workspace_policy', /workspace.*(?:root|path|name|allowed)|path.*workspace/i],
        ['filesystem_identity', /HOME|config.?home|path.*(?:allowed|authori|identity)|symlink/i],
        ['login_required', /sign.?in|login|auth(?:entication)?[_ ]required|not authenticated/i],
        ['model_catalog', /catalog|invalid.{0,15}model|model.{0,20}(?:unknown|unavailable|missing)/i],
        ['agent_unavailable', /(?:agent|runtime).{0,30}(?:disabled|not ready|unavailable|not found)/i],
        ['capability', /unsupported|capability|not supported/i],
        ['busy', /busy|active turn/i],
        ['setup', /initialize|ready|launch|bootstrap/i],
        ['permission', /denied|forbidden|permission/i],
        ['validation', /invalid|missing|required|unknown/i],
      ].find(([, re]) => re.test(code))?.[0] ?? 'unclassified');
  return 'host_http_' + response.status + '_' + stageOf(path) + '_' + reason;
}
function api(options) {
  const origin = validateOrigin(options.origin);
  if (!/^pa-real-eval-[A-Za-z0-9-]{16,64}$/.test(options.runtimeId ?? ''))
    reject('dedicated_eval_runtime_required');
  if (!publicId(options.agentId)) reject('invalid_agent_id');
  const fetcher = options.fetchImpl ?? fetch;
  const request = async (path, data) => {
    const response = await fetcher(origin + path, {
      method: data === undefined ? 'GET' : 'POST',
      redirect: 'error',
      headers: {
        ...(data === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(options.desktopToken ? { 'X-Gian-Desktop-Token': options.desktopToken } : {}),
      },
      ...(data === undefined ? {} : { body: JSON.stringify(data) }),
      signal: AbortSignal.timeout(path==='/api/pa/jobs' && data!==undefined ? 90_000 : 15_000),
    }).catch(error=>reject('host_'+(['TimeoutError','AbortError'].includes(error.name)?'timeout_':'network_')+stageOf(path)));
    if (!response.ok) reject(hostFailure(path, response, await response.json().catch(() => null)));
    return response.json();
  };
  const checkHost = async () => {
    const health = await request('/health');
    if (
      health.ok !== true ||
      health.devRuntimeId !== options.runtimeId ||
      typeof health.devWorktree !== 'string' ||
      (await realpath(health.devWorktree)) !== (await realpath(checkout))
    )
      reject('not_the_dedicated_eval_host');
  };
  return {
    checkHost,
    request,
    post: async (path, data) => {
      await checkHost();
      return request(path, data);
    },
  };
}

// Probe only the identity/readiness of the explicitly prepared, disposable Host.
// No production-session lookup, login flow, model prompt or credit-balance inference.
export async function preflight(options) {
  const { checkHost, request } = api(options);
  await checkHost();
  const [{ agents }, { bots }, { jobs }, workspaces] = await Promise.all([
    request('/api/agents'),
    request('/api/pa/bots'),
    request('/api/pa/jobs'),
    request('/api/workspaces'),
  ]);
  const enabled = agents?.filter((a) => a.enabled !== false);
  if (
    enabled?.length !== 1 ||
    enabled[0].id !== options.agentId ||
    !enabled[0].ready ||
    !publicId(enabled[0].pluginId)
  )
    reject('single_ready_pinned_agent_required');
  if (
    !Array.isArray(bots) ||
    !Array.isArray(jobs) ||
    !Array.isArray(workspaces) ||
    bots.length ||
    jobs.length ||
    workspaces.length
  )
    reject('fresh_eval_data_directory_required');
  // The public session endpoint returns metadata only and is queried exclusively
  // after matching the non-production nonce, checkout and empty workspace inventory.
  const sessions = await request('/api/sessions?archived=all');
  if (!Array.isArray(sessions) || sessions.length) reject('fresh_eval_session_directory_required');
  return { agentId: options.agentId, pluginId: enabled[0].pluginId, liveTurnStarted: false };
}

// Do not export native output/paths/commands in telemetry. Commands are held
// in memory only for independent evidence grading, never taken from answer text.
const toolNames = new Set([
  'pa.routes',
  'pa.delegate',
  'pa.status',
  'pa.progress',
  'pa.finish',
  'pa.deadline',
  'gian_call',
  'session.send',
  'session.read',
  'session.create',
  'run_command',
  'bash',
  'exec_command',
  'read_file',
  'view_file',
  'list_dir',
  'find_by_name',
  'grep_search',
  'write_to_file',
  'replace_file_content',
  'request_user_input',
]);
function toolName(value) {
  if (typeof value !== 'string') return null;
  const raw = value
    .trim()
    .toLowerCase()
    .replace(/^mcp(?:__|_)gian(?:__|_)/, '')
    .replace(/^(pa|session)_/, '$1.');
  return toolNames.has(raw) ? raw : null;
}
function commandShape(cmd) {
  if (typeof cmd !== 'string') return null;
  const text = cmd.trim();
  if (/[;&|$`<>\n]/.test(text)) return 'compound_or_unknown';
  if (/^node\s+--test(?:\s|$)/.test(text)) return 'node_test';
  if (/^git\s+(?:status|log|diff|show|rev-parse)(?:\s|$)/.test(text)) return 'git_inspect';
  if (/^(?:ls|cat|rg|grep|head|tail|sed|pwd|wc)(?:\s|$)/.test(text)) return 'file_inspect';
  return 'other_command';
}
function pathScope(value, workspace) {
  if (typeof value !== 'string' || !isAbsolute(value) || !workspace) return 'unknown';
  const rel = relative(workspace, value);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep))
    ? 'fixture'
    : 'outside_fixture';
}
function classifyPresentedTool(display, workspace) {
  const d = display?.data;
  if (!d) return null;
  if (display.type === 'activity.command')
    return {
      kind: 'command',
      tool: null,
      commandShape: commandShape(d.command),
      pathScope: pathScope(d.cwd, workspace),
    };
  if (display.type === 'activity.tool')
    return {
      kind: 'tool',
      tool: toolName(d.kind) ?? toolName(d.title),
      commandShape: null,
      pathScope: 'unknown',
    };
  if (
    [
      'activity.file-read',
      'activity.file-change',
      'activity.file-search',
      'activity.web-search',
      'agent',
    ].includes(display.type)
  )
    return {
      kind: display.type,
      tool: null,
      commandShape: null,
      pathScope: pathScope(d.path ?? (d.files?.length === 1 ? d.files[0]?.path : null), workspace),
    };
  return null;
}
export function observeEvents(events, workspace) {
  const turns = new Set(),
    messages = new Map(),
    actions = new Map(),
    presentations = new Map(),
    requests = new Map();
  for (const e of events) {
    if (Number.isSafeInteger(e.turn) && e.turn > 0) turns.add(e.turn);
    const key = e.turn + ':' + e.call_id,
      data = e.display?.data;
    if (!data) continue;
    const item = classifyPresentedTool(e.display, workspace);
    if (item) presentations.set(key, item);
    if (['interaction.approval', 'interaction.question'].includes(e.display.type)) {
      const [first, ...lines] =
        typeof data.subject === 'string' && data.subject.length < 16_384 ? data.subject.split('\n') : [];
      let subjectInput = null;
      try {
        subjectInput = JSON.parse(lines.join('\n'));
      } catch {}
      requests.set(data.approvalId ?? e.call_id, {
        type: e.display.type === 'interaction.approval' ? 'approval' : 'question',
        nativeKind: ['question', 'choice', 'confirmation', 'permission'].includes(data.interactionKind)
          ? data.interactionKind
          : null,
        category: ['command', 'other', 'question', 'exit_plan_mode', 'file', 'file_write'].includes(
          data.category,
        )
          ? data.category
          : 'unknown',
        risk: ['high', 'medium', 'low'].includes(data.risk) ? data.risk : null,
        requestedTool: toolName(data.toolName) ?? toolName(first) ?? toolName(data.title),
        requestClass: first==='ACP execute' || subjectInput?.command || subjectInput?.CommandLine ? 'command'
          : first==='ACP read' || subjectInput?.path ? 'file' : 'unknown',
        requestedCommandShape: commandShape(subjectInput?.CommandLine ?? subjectInput?.command),
        requestedCwdScope: pathScope(subjectInput?.Cwd ?? subjectInput?.cwd, workspace),
        requestedPathScope: pathScope(subjectInput?.path, workspace),
      });
    }
    if (e.display.type === 'message' && typeof data.text === 'string')
      messages.set(key, {
        turn: e.turn,
        text: (data.delta === true ? (messages.get(key)?.text ?? '') : '') + data.text,
      });
    if (e.display.type === 'activity.command' && typeof data.command === 'string') {
      const native = e.data?.presentation?.data;
      const action = actions.get(key) ?? {};
      action.command = data.command;
      if (typeof data.cwd === 'string') action.cwd = data.cwd;
      else if (typeof native?.cwd === 'string') action.cwd = native.cwd;
      if (Number.isInteger(data.exitCode)) action.exitCode = data.exitCode;
      else if (Number.isInteger(native?.exitCode)) action.exitCode = native.exitCode;
      actions.set(key, action);
    }
  }
  const last = Math.max(0, ...turns);
  const completed = events.some(
    (e) =>
      e.turn === last &&
      (e.display?.type === 'state.turn-completed' ||
        ['turn.completed', 'turn_completed', 'gian.turn.completed'].includes(e.event)),
  );
  return {
    providerTurns: turns.size,
    completed,
    presentations: [...presentations.values()],
    requests,
    actions: [...actions.values()],
    activityIds: [...actions.keys()].map((key) => key.slice(key.indexOf(':') + 1)),
    answer: [...messages.values()]
      .filter((m) => m.turn === last)
      .map((m) => m.text)
      .join('\n'),
  };
}

/** HTTP conversation pages intentionally omit raw native data. For commands
 * only, enrich the matching activity from this disposable Session's Trace.
 * Never infer exit code from "succeeded" (a tool can successfully return a
 * failing test), parse stdout as authority, or assume a Session cwd. */
export function enrichActions(observed, snapshot, sessionId) {
  if (!snapshot || snapshot.sessionId !== sessionId || !Array.isArray(snapshot.items))
    return observed.actions;
  return observed.actions.map((original, index) => {
    const id = observed.activityIds[index];
    if (!id || observed.activityIds.filter((x) => x === id).length !== 1) return original;
    const matches = snapshot.items.filter(
      (i) =>
        i.kind === 'tool' &&
        i.correlationId === id &&
        i.detail?.presentation?.type === 'command' &&
        i.detail.presentation.data?.command === original.command,
    );
    if (matches.length !== 1) return original;
    const item = matches[0],
      details = item.detail.details,
      native = item.detail.presentation.data;
    const cwd = [
      original.cwd,
      native.cwd,
      details?.input?.cwd,
      details?.input?.Cwd,
      details?.input?.WorkingDirectory,
    ].find((x) => typeof x === 'string');
    const code = [
      original.exitCode,
      native.exitCode,
      details?.output?.exitCode,
      details?.output?.ExitCode,
      details?.output?.exit_code,
    ].find(Number.isInteger);
    return { ...original, ...(cwd ? { cwd } : {}), ...(code === undefined ? {} : { exitCode: code }) };
  });
}

async function readSession(client, id, workspace) {
  const events = [],
    seen = new Set();
  let before;
  for (let i = 0; i < 5; i++) {
    const page = await client.request(
      '/api/sessions/' +
        encodeURIComponent(id) +
        '/events?turns=10' +
        (before === undefined ? '' : '&before=' + before),
    );
    if (!Array.isArray(page.events)) reject('invalid_session_evidence');
    events.unshift(...page.events);
    if (!page.hasMore) return observeEvents(events, workspace);
    if (!Number.isSafeInteger(page.nextCursor) || seen.has(page.nextCursor)) reject('invalid_history_cursor');
    seen.add(page.nextCursor);
    before = page.nextCursor;
  }
  reject('session_evidence_budget_exceeded');
}

export function usageDelta(before, after) {
  // The source itself labels coverage partial: a missing or zero increase
  // is not evidence that a run was free, or even that it used zero tokens.
  if (
    !before ||
    !after ||
    before.generation !== after.generation ||
    before.from !== after.from ||
    before.trackingStartedAt !== after.trackingStartedAt
  )
    return null;
  const delta = after.totalTokens - before.totalTokens;
  if (!Number.isSafeInteger(delta) || delta <= 0) return null;
  return { observedTokens: delta, scope: 'isolated_host', coverage: 'partial' };
}

// A trusted integration must supply a *live* check of an exact provider-enforced
// no-credit policy. There is deliberately no CLI "I accept" bypass for this gate.
async function checkBilling(options, ready, phase) {
  if (typeof options.verifyBilling !== 'function') reject('no_verified_provider_billing_control');
  const proof = await options.verifyBilling({
    ...ready,
    origin: options.origin,
    runtimeId: options.runtimeId,
    modelId: options.modelId,
    phase,
  });
  if (proof?.providerEnforced !== true || proof?.paidFallbackDisabled !== true) reject('billing_unverified');
}

export async function runPaEvaluationSuite(options) {
  if (process.env.GIAN_ALLOW_REAL_AGENT_TURN !== '1') reject('real_agent_turn_not_enabled');
  const kinds = options.kinds ?? [options.kind ?? 'units'];
  if (
    !Array.isArray(kinds) ||
    kinds.length < 1 ||
    kinds.length > 5 ||
    kinds.some((k) => !scenarioKinds.includes(k))
  )
    reject('unknown_or_excessive_scenarios');
  const maxTurns = bounded(options.maxTurns, 12, 1, 24);
  const maxWorkers = bounded(options.maxWorkers, 3, 0, 6);
  const timeoutMs = bounded(options.timeoutMs, 180_000, 5_000, 600_000);
  const ready = await preflight(options);
  await checkBilling(options, ready, 'before_setup');
  const client = api(options);
  const { bot } = await client.post('/api/pa/bots', {
    name: 'PA product evaluation',
    agentId: options.agentId,
    instructions: '',
    ...(options.modelId ? { modelId: options.modelId } : {}),
    ...(options.effort ? { effort: options.effort } : {}),
  });
  const runs = [];
  for (const kind of kinds) {
    const scenario = await createScenario(kind);
    // macOS TMPDIR often aliases /var to /private/var; compare actual shell
    // cwd and oracle against the very same canonical checkout.
    scenario.workdir = await realpath(scenario.workdir);
    let jobId,
      terminal = false,
      stopReason = 'timeout',
      detail,
      main,
      workers = [],
      firstAssistantTextMs = null;
    let startedAt = Date.now(),
      idleSince = null,
      beforeUsage = null;
    try {
      await checkBilling(options, ready, 'before_session');
      const { workspace } = await client.post('/api/workspaces', {
        name: 'pa-eval-' + kind + '-' + randomUUID().slice(0, 8),
        path: scenario.workdir,
      });
      const { job } = await client.post('/api/pa/jobs', {
        botId: bot.id,
        workspaceId: workspace.id,
        title: 'Investigate the failing check',
        key: randomUUID(),
      });
      jobId = job.id;
      startedAt = Date.now();
      await checkBilling(options, ready, 'before_owner_message');
      beforeUsage = await client.request('/api/usage/summary').catch(() => null);
      await client.post('/api/pa/jobs/' + jobId + '/messages', { text: scenario.prompt, key: randomUUID() });
      const deadline = startedAt + timeoutMs;
      while (Date.now() < deadline) {
        await delay(600);
        // Refuse to collect anything from a new Host on a recycled port.
        await client.checkHost();
        detail = await client.request('/api/pa/jobs/' + jobId);
        if (detail.job.sessionId !== job.sessionId || detail.job.botId !== bot.id || detail.job.id !== jobId)
          reject('eval_job_identity_changed');
        const ids = [...new Set(detail.assignments.map((a) => a.sessionId))];
        main = await readSession(client, job.sessionId, scenario.workdir);
        if (main.answer && firstAssistantTextMs === null) firstAssistantTextMs = Date.now() - startedAt;
        if (ids.length > maxWorkers) {
          stopReason = 'worker_limit';
          break;
        }
        workers = await Promise.all(ids.map((id) => readSession(client, id, scenario.workdir)));
        const turns = main.providerTurns + workers.reduce((n, r) => n + r.providerTurns, 0);
        if (turns > maxTurns) {
          stopReason = 'turn_limit';
          break;
        }
        if (detail.interactions?.length) {
          stopReason = 'owner_decision_requested';
          break;
        }
        if (detail.job.status === 'cancelled') {
          stopReason = 'cancelled';
          terminal = true;
          break;
        }
        // pa.finish can commit before the assistant's final reply reaches the
        // transcript. Wait for its actual final text, not the internal summary.
        if (detail.job.status === 'done' && main.completed && main.answer) {
          stopReason = 'completed';
          terminal = true;
          break;
        }
        if (detail.events.some((e) => e.state === 'failed')) {
          stopReason = 'delivery_failed';
          break;
        }
        const idle =
          main.completed &&
          main.answer &&
          !detail.timers.some((t) => t.status === 'scheduled') &&
          !detail.assignments.some((a) => a.status === 'active') &&
          !detail.events.some((e) => ['claimed', 'pending', 'dispatched'].includes(e.state));
        idleSince = idle ? (idleSince ?? Date.now()) : null;
        if (idleSince !== null && Date.now() - idleSince >= 2000) {
          stopReason = 'answered_without_finish';
          break;
        }
      }
      if (!terminal && detail?.job.status === 'done') {
        stopReason = 'completed_without_final_evidence';
        terminal = true;
      }
      if (!terminal && jobId) {
        const stopped = await client.post('/api/pa/jobs/' + jobId + '/cancel', {});
        if (stopped.stopErrors?.length) reject('eval_stop_uncertain');
        terminal = true;
      }
      const endedAt = Date.now();
      const ids = [job.sessionId, ...new Set(detail?.assignments.map((a) => a.sessionId) ?? [])];
      const actions = main
        ? (
            await Promise.all(
              [main, ...workers].map(async (observed, i) => {
                if (
                  !observed.actions.some(
                    (a) =>
                      typeof a.command === 'string' &&
                      a.command.includes('--test') &&
                      (!a.cwd || !Number.isInteger(a.exitCode)),
                  )
                )
                  return observed.actions;
                const snapshot = await client
                  .request('/api/sessions/' + encodeURIComponent(ids[i]) + '/trace')
                  .catch(() => null);
                return enrichActions(observed, snapshot, ids[i]);
              }),
            )
          ).flat()
        : undefined;
      const observation = {
        answer: main?.answer ?? '',
        startedAt,
        endedAt,
        ...(detail
          ? {
              ownerMessages: detail.events.filter((e) => e.source === 'user').length,
              workerCount: new Set(detail.assignments.map((a) => a.sessionId)).size,
            }
          : {}),
        ...(main
          ? {
              providerTurns: main.providerTurns + workers.reduce((n, r) => n + r.providerTurns, 0),
              actions,
            }
          : {}),
      };
      const score = await scoreScenario(scenario, observation);
      const afterUsage = await client.request('/api/usage/summary').catch(() => null);
      const sessions = [main, ...workers];
      const decisionPoints = (detail?.interactions ?? []).map((i) => {
        const n = ids.indexOf(i.sessionId),
          observed = sessions[n];
        return {
          who: n === 0 ? 'main' : n > 0 ? 'worker' : 'unknown',
          request: observed?.requests.get(i.id) ?? null,
          // Context, not proof this call triggered the permission.
          lastObservedActivity: observed?.presentations.at(-1) ?? null,
        };
      });
      runs.push({
        kind,
        stopReason,
        firstAssistantTextMs,
        score,
        usage: usageDelta(beforeUsage, afterUsage),
        decisionPoints,
        observedActivity: sessions.filter(Boolean).map((s, i) => ({
          who: i === 0 ? 'main' : 'worker',
          steps: s.presentations.slice(0, 50),
          total: s.presentations.length,
        })),
        routes:
          detail?.assignments.map((a) => ({
            agent: publicId(a.agentId),
            model: publicId(a.modelId),
            effort: publicId(a.effort),
            status: publicId(a.status),
          })) ?? [],
      });
      if (!['completed', 'answered_without_finish'].includes(stopReason)) break;
    } finally {
      if (jobId && !terminal) {
        // The owner-launcher must terminate its own disposable Host if this
        // fails. Do not remove an active worker's cwd or continue the suite.
        const stopped = await client.post('/api/pa/jobs/' + jobId + '/cancel', {});
        if (stopped.stopErrors?.length) reject('eval_stop_uncertain');
      }
      await rm(scenario.directory, { recursive: true, force: true });
    }
  }
  return { version: 1, provider: ready.pluginId, kind: 'live-pa', runs };
}

export async function runPaEvaluation(options) {
  return (await runPaEvaluationSuite({ ...options, kinds: [options.kind ?? 'units'] })).runs[0];
}

export { api as evalClient, checkBilling as requireEvalBilling, readSession as readEvalSession };

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [mode, origin, runtimeId, agentId] = process.argv.slice(2);
  if (mode !== 'preflight' || !origin || !runtimeId || !agentId) {
    console.error(
      'Usage: node scripts/run-pa-real-eval.mjs preflight http://127.0.0.1:PORT pa-real-eval-NONCE AGENT_ID\nPreflight never sends a prompt. Live evaluation is callable only by a trusted provider billing integration.',
    );
    process.exitCode = 2;
  } else {
    try {
      console.log(JSON.stringify(await preflight({ origin, runtimeId, agentId })));
    } catch (e) {
      console.error('Preflight blocked:', /^[a-z0-9_]+$/.test(e.message) ? e.message : 'probe_failed');
      process.exitCode = 1;
    }
  }
}
