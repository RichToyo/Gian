import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const github = 'https://api.github.com';
const pageSize = 100,
  maxPages = 5;
const sha = (s) => typeof s === 'string' && /^[a-f0-9]{40}$/.test(s);
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const label = (s) => (typeof s === 'string' ? s.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 100) : '');
const usage = `Run one read-only GitHub snapshot:
  node scripts/pa-github-connector.mjs --mode pr|ci --repo OWNER/REPO --pr NUMBER --host http://127.0.0.1:PORT
Requires GIAN_PA_CONNECTOR_TOKEN (issued for one PA job). Public repos do not need a GitHub login.
Optionally set PA_GITHUB_READ_TOKEN with read-only pull requests, checks, commit statuses and Actions permissions.
Add --interval SECONDS (minimum 60) for periodic snapshots. Default: run once and exit.
CI observes this PR head SHA in its base repository, not merge-queue checks or branch-protection requirements.`;

function validate(repo, pr, mode) {
  if (
    typeof repo !== 'string' ||
    !/^[A-Za-z0-9_-]+\/[A-Za-z0-9_.-]+$/.test(repo) ||
    repo.split('/').some((p) => p === '.' || p === '..')
  )
    throw new Error('Expected OWNER/REPO');
  if (!Number.isSafeInteger(pr) || pr <= 0 || !['pr', 'ci'].includes(mode))
    throw new Error('Invalid PR number or mode');
}
function destination(host) {
  const u = new URL(host);
  if (
    u.protocol !== 'http:' ||
    !['127.0.0.1', '[::1]'].includes(u.hostname) ||
    !u.port ||
    u.username ||
    u.password ||
    u.pathname !== '/' ||
    u.search ||
    u.hash
  )
    throw new Error('Host must be a literal HTTP loopback origin with an explicit port');
  return u.origin + '/integrations/pa/events';
}
function statusError(name, res) {
  const now = Date.now();
  const reset = Number(res.headers.get('x-ratelimit-reset') || 0) * 1000;
  const after = res.headers.get('retry-after') ?? '';
  const retryMs = /^\d+$/.test(after) ? Number(after) * 1000 : Date.parse(after) - now;
  const limited =
    res.status === 429 ||
    (res.status === 403 && (res.headers.get('x-ratelimit-remaining') === '0' || retryMs > 0));
  const error = new Error(name + ' returned HTTP ' + res.status + (limited ? ' (rate limited)' : ''));
  error.statusCode = res.status;
  if (limited) {
    error.retryMs = Math.max(
      60000,
      Number.isFinite(retryMs) ? retryMs : 0,
      Number.isFinite(reset) ? reset - now : 0,
    );
  }
  return error;
}
async function readGithub(path, token, fetcher) {
  if (token && /^pa1_/.test(token)) throw new Error('Refusing to send a PA credential to GitHub');
  const headers = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'Gian-PA-read-only-connector',
  };
  if (token) headers.Authorization = 'Bearer ' + token;
  const response = await fetcher(github + path, {
    method: 'GET',
    headers,
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw statusError('GitHub', response);
  return { body: await response.json(), next: /rel="next"/i.test(response.headers.get('link') ?? '') };
}
const iso = (value) =>
  typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(value) ? value : null;
function prState(value, repo, number) {
  if (
    value?.number !== number ||
    !sha(value?.head?.sha) ||
    !sha(value?.base?.sha) ||
    value?.base?.repo?.full_name?.toLowerCase() !== repo.toLowerCase() ||
    !['open', 'closed'].includes(value.state) ||
    typeof value.merged !== 'boolean' ||
    typeof value.draft !== 'boolean'
  )
    throw new Error('Unexpected GitHub PR identity or state');
  return {
    repo: repo.toLowerCase(),
    pr: number,
    head: value.head.sha,
    headRepo: typeof value.head.repo?.full_name === 'string' ? value.head.repo.full_name.toLowerCase() : null,
    headBranch: typeof value.head.ref === 'string' ? value.head.ref : null,
    base: value.base.sha,
    state: value.merged ? 'merged' : value.state,
    draft: value.draft,
    mergeConflict:
      value.state !== 'open'
        ? null
        : value.mergeable === true
          ? false
          : value.mergeable === false
            ? true
            : null,
    updatedAt: iso(value.updated_at),
  };
}
const pending = ['queued', 'in_progress', 'waiting', 'requested', 'pending'];
const fail = ['action_required', 'cancelled', 'failure', 'stale', 'timed_out', 'startup_failure'];
function checkRow(r, head) {
  if (r?.head_sha !== head || !Number.isSafeInteger(r.id))
    throw new Error('Unexpected check-run identity or revision');
  return { type: 'check', id: r.id, name: label(r.name), result: runResult(r) };
}
function runResult(r) {
  return pending.includes(r.status)
    ? 'pending'
    : r.status !== 'completed'
      ? 'unknown'
      : fail.includes(r.conclusion)
        ? 'failure'
        : ['neutral', 'skipped', 'success'].includes(r.conclusion)
          ? r.conclusion
          : 'unknown';
}
function statusRow(r) {
  if (!Number.isSafeInteger(r?.id)) throw new Error('Unexpected commit-status identity');
  return {
    type: 'status',
    id: r.id,
    name: label(r.context),
    result:
      r.state === 'error'
        ? 'failure'
        : ['failure', 'success', 'pending'].includes(r.state)
          ? r.state
          : 'unknown',
  };
}
function workflowRow(r, target) {
  if (r?.head_sha !== target.head || !Number.isSafeInteger(r.id))
    throw new Error('Unexpected workflow run identity or revision');
  const row = {
    id: r.id,
    type: 'workflow',
    result: runResult(r),
    name: label(r.name),
    workflowId: r.workflow_id,
    number: r.run_number,
    attempt: r.run_attempt,
    event: r.event,
    association: 'unattributed',
  };
  if (!['pull_request', 'push'].includes(r.event)) return { ...row, association: 'unrelated' };
  if (r.repository?.full_name?.toLowerCase() !== target.repo) return row;
  const bySource =
    target.headRepo && target.headBranch && r.head_repository?.full_name && r.head_branch
      ? r.head_repository.full_name.toLowerCase() === target.headRepo && r.head_branch === target.headBranch
      : null;
  if (r.event === 'push' && target.repo !== target.headRepo) return { ...row, association: 'unrelated' };
  // For fork PR workflows GitHub often returns an empty pull_requests array.
  // When GitHub supplies a list, it takes precedence over coincident SHA/branch.
  if (Array.isArray(r.pull_requests) && r.pull_requests.length > 0) {
    if (!r.pull_requests.some((p) => p.number === target.pr)) return { ...row, association: 'unrelated' };
    if (bySource === false) return row;
    row.association = 'pr';
  } else if (bySource !== null) {
    row.association = bySource ? 'head-source' : 'unrelated';
  }
  if (
    ![r.run_number, r.run_attempt, r.workflow_id].every((n) => Number.isSafeInteger(n) && n > 0) &&
    row.association !== 'unrelated'
  )
    row.association = 'unattributed';
  return row;
}
async function listAtHead(base, target, which, get) {
  const { head } = target;
  const checks = which === 'checks',
    workflow = which === 'workflows',
    seen = new Map();
  let total = null,
    complete = false;
  for (let p = 1; p <= maxPages; p++) {
    const path = workflow
      ? base + '/actions/runs?head_sha=' + head + '&'
      : base + '/commits/' + head + '/' + (checks ? 'check-runs?filter=latest&' : 'status?');
    let response;
    try {
      response = await get(path + 'per_page=' + pageSize + '&page=' + p);
    } catch (error) {
      if (!error.retryMs && [403, 404].includes(error.statusCode))
        return {
          rows: [...seen.values()],
          complete: false,
          reportedTotal: total,
          unavailable: error.statusCode,
        };
      throw error;
    }
    const { body, next } = response;
    const entries = workflow ? body.workflow_runs : checks ? body.check_runs : body.statuses;
    if (
      !Array.isArray(entries) ||
      !Number.isSafeInteger(body.total_count) ||
      body.total_count < 0 ||
      (which === 'statuses' && body.sha !== head)
    )
      throw new Error('Unexpected GitHub CI page or revision');
    if (total !== null && total !== body.total_count) break; // changed while paging
    total = body.total_count;
    for (const v of entries) {
      const row = workflow ? workflowRow(v, target) : checks ? checkRow(v, head) : statusRow(v);
      if (!workflow || !seen.has(row.id) || seen.get(row.id).attempt <= row.attempt) seen.set(row.id, row);
    }
    if (!next && seen.size === total) {
      complete = true;
      break;
    }
    if (!next && entries.length < pageSize) break;
  }
  return { rows: [...seen.values()], complete, reportedTotal: total };
}
function summarizeWorkflows(source) {
  const contexts = new Map();
  let unattributed = 0,
    unrelated = 0,
    superseded = 0;
  for (const r of source.rows) {
    if (r.association === 'unrelated') {
      unrelated++;
      continue;
    }
    if (r.association === 'unattributed') {
      unattributed++;
      continue;
    }
    const key = r.event + ':' + r.workflowId,
      prior = contexts.get(key);
    if (prior) {
      if (prior.number === r.number && prior.id !== r.id) {
        unattributed++;
        continue;
      }
      superseded++;
      if (prior.number > r.number || (prior.number === r.number && prior.attempt > r.attempt)) continue;
    }
    contexts.set(key, r);
  }
  const selected = [...contexts.values()].sort((a, b) => a.id - b.id);
  return {
    rows: selected,
    complete: source.complete && unattributed === 0,
    unattributed,
    unrelated,
    superseded,
  };
}
function tally(rows) {
  const counts = { failure: 0, pending: 0, success: 0, neutral: 0, skipped: 0, unknown: 0 };
  for (const row of rows) counts[row.result]++;
  return counts;
}
function ciSummary(checks, statuses, workflows) {
  const rows = [...checks.rows, ...statuses.rows].sort((a, b) => a.type.localeCompare(b.type) || a.id - b.id);
  const runs = summarizeWorkflows(workflows),
    all = [...rows, ...runs.rows];
  const counts = tally(rows),
    overall = tally(all);
  const complete = checks.complete && statuses.complete && runs.complete;
  // A known failing check remains real on a partial page. Absence of a failure
  // is not evidence of green if pages are missing, empty or inconclusive.
  const confirmedFailure =
    counts.failure > 0 || (runs.complete && runs.rows.some((r) => r.result === 'failure'));
  const state = confirmedFailure
    ? 'observed-failure'
    : !complete || overall.unknown
      ? 'unknown'
      : overall.pending
        ? 'pending'
        : overall.success
          ? 'observed-success'
          : all.length
            ? 'no-successful-checks'
            : 'no-observations';
  return {
    state,
    complete,
    counts,
    checkTotal: checks.reportedTotal,
    statusTotal: statuses.reportedTotal,
    workflowRuns: {
      totalAtHead: workflows.reportedTotal,
      selected: runs.rows.length,
      counts: tally(runs.rows),
      unattributed: runs.unattributed,
      unrelated: runs.unrelated,
      superseded: runs.superseded,
    },
    unavailable: {
      checks: checks.unavailable ?? null,
      statuses: statuses.unavailable ?? null,
      actions: workflows.unavailable ?? null,
    },
    failures: all
      .filter((v) => v.result === 'failure')
      .slice(0, 12)
      .map(({ type, id, name }) => ({ type, id, name })),
    snapshotDigest: hash(all),
  };
}

/** Both modes emit observations, not PR/merge authorization or webhook history. */
export async function collectGithubEvent({ mode, repo, pr, githubToken, fetcher = fetch }) {
  validate(repo, pr, mode);
  const base = '/repos/' + repo,
    get = (path) => readGithub(path, githubToken, fetcher);
  const getPr = async () => prState((await get(base + '/pulls/' + pr)).body, repo, pr);
  const initial = await getPr();
  let data = initial;
  if (mode === 'ci') {
    const checks = await listAtHead(base, initial, 'checks', get);
    const statuses = await listAtHead(base, initial, 'statuses', get);
    const workflows = await listAtHead(base, initial, 'workflows', get);
    const final = await getPr();
    if (
      final.head !== initial.head ||
      final.headRepo !== initial.headRepo ||
      final.headBranch !== initial.headBranch
    ) {
      const changed = new Error('PR head changed during CI collection; retry on next poll');
      changed.retryMs = 1000;
      throw changed;
    }
    data = {
      repo: initial.repo,
      pr,
      head: initial.head,
      scope: 'base-repository/pr-head',
      ...ciSummary(checks, statuses, workflows),
    };
  }
  const kind = 'github.' + mode + '.snapshot';
  return { id: 'gh-' + mode + '-' + hash(data), kind, data };
}

export async function deliverPaEvent({ host, token, event, fetcher = fetch }) {
  const target = destination(host);
  if (typeof token !== 'string' || !/^pa1_[A-Za-z0-9_-]{43}$/.test(token))
    throw new Error('Expected a job-scoped PA connector token');
  const res = await fetcher(target, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify(event),
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw statusError('Local PA Host', res);
  const receipt = await res.json();
  if (typeof receipt.id !== 'string' || typeof receipt.duplicate !== 'boolean')
    throw new Error('Unexpected local PA receipt');
  return { id: receipt.id, duplicate: receipt.duplicate };
}

async function main(argv) {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(usage);
    return;
  }
  const options = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i];
    if (
      !['--host', '--mode', '--repo', '--pr', '--interval'].includes(key) ||
      !argv[i + 1] ||
      Object.hasOwn(options, key)
    )
      throw new Error(usage);
    options[key] = argv[i + 1];
  }
  const host = options['--host'],
    mode = options['--mode'],
    repo = options['--repo'],
    pr = Number(options['--pr']);
  const interval = options['--interval'] === undefined ? null : Number(options['--interval']);
  if (interval !== null && (!Number.isSafeInteger(interval) || interval < 60 || interval > 86400))
    throw new Error('Interval must be 60..86400 seconds');
  validate(repo, pr, mode);
  destination(host);
  const token = process.env.GIAN_PA_CONNECTOR_TOKEN;
  if (!/^pa1_[A-Za-z0-9_-]{43}$/.test(token ?? ''))
    throw new Error('Set GIAN_PA_CONNECTOR_TOKEN before polling');
  do {
    try {
      const event = await collectGithubEvent({
        mode,
        repo,
        pr,
        githubToken: process.env.PA_GITHUB_READ_TOKEN,
      });
      const receipt = await deliverPaEvent({ host, token, event });
      console.log(
        JSON.stringify({ repo, pr, mode, head: event.data.head, state: event.data.state, ...receipt }),
      );
    } catch (error) {
      if (interval === null || !error.retryMs) throw error;
      console.error(error.message);
      await delay(Math.max(interval * 1000, Math.min(error.retryMs, 86400000)));
      continue;
    }
    if (interval !== null) await delay(interval * 1000);
  } while (interval !== null);
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
