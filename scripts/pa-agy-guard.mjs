import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
const exec = promisify(execFile);
const exactKeys = (x, keys) =>
  x &&
  Object.getPrototypeOf(x) === Object.prototype &&
  Object.keys(x).length === keys.length &&
  keys.every((key) => Object.hasOwn(x, key));
export function publicPairForEvaluation(pair) {
  if (!exactKeys(pair, ['prEvent', 'ciEvent'])) throw Error('invalid_public_pair');
  const output = {};
  for (const kind of ['pr', 'ci']) {
    const e = pair[kind + 'Event'],
      data = e?.data;
    if (
      !exactKeys(e, ['kind', 'id', 'data']) ||
      !data ||
      Object.getPrototypeOf(data) !== Object.prototype ||
      e.kind !== 'github.' + kind + '.snapshot' ||
      data.repo !== 'cli/cli' ||
      data.pr !== 15190 ||
      !/^[0-9a-f]{40}$/.test(data.head) ||
      e.id !== 'gh-' + kind + '-' + createHash('sha256').update(JSON.stringify(data)).digest('hex')
    )
      throw Error('invalid_public_envelope');
    const allowed =
      kind === 'pr'
        ? [
            'repo',
            'pr',
            'base',
            'head',
            'headBranch',
            'headRepo',
            'mergeConflict',
            'draft',
            'state',
            'updatedAt',
          ]
        : [
            'repo',
            'pr',
            'head',
            'scope',
            'state',
            'counts',
            'checkTotal',
            'statusTotal',
            'complete',
            'failures',
            'unavailable',
            'workflowRuns',
            'snapshotDigest',
          ];
    if (Object.keys(data).some((k) => !allowed.includes(k))) throw Error('unknown_public_fact');
    const projected = { repo: data.repo, pr: data.pr, head: data.head, state: data.state };
    if (kind === 'ci') {
      if (
        !Array.isArray(data.failures) ||
        data.failures.length > 12 ||
        data.failures.some(
          (x) => !x || typeof x.name !== 'string' || x.name.length > 100 || /[\x00-\x1f]/.test(x.name),
        )
      )
        throw Error('invalid_check_names');
      projected.failures = data.failures.map(({ name }) => ({ name }));
    }
    output[kind + 'Event'] = { id: e.id, kind: e.kind, data: projected };
  }
  if (output.prEvent.data.head !== output.ciEvent.data.head) throw Error('public_observations_disagree');
  return output;
}
export const auditedArgs = [
  '--settings',
  '{"useG1Credits":false,"allowNonWorkspaceAccess":false}',
  'acp',
  '--disable-telemetry',
  '--include-default-customizations=false',
];

export function descendantAgyPids(rows, parent, binary) {
  const table = new Map(rows.map((r) => [r.pid, r]));
  return rows
    .filter((row) => {
      if (row.comm !== binary) return false;
      const seen = new Set();
      for (let next = row.ppid; next && !seen.has(next); next = table.get(next)?.ppid) {
        if (next === parent) return true;
        seen.add(next);
      }
      return false;
    })
    .map((r) => r.pid);
}
export function classifyAgyArgs(command, binary) {
  if (command === [binary, ...auditedArgs].join(' ')) return 'guarded-acp';
  if (command === binary + ' --output-format json models' || command === binary + ' --version')
    return 'metadata';
  return 'unsafe-or-unrecognized';
}
// Process names only for the ancestry map. Fetch argv solely for this
// disposable Host's exact audited executable, never the user's other sessions.
export async function verifiedAgyChildren(hostPid, binary) {
  const { stdout } = await exec('/bin/ps', ['-axo', 'pid=,ppid=,comm='], { maxBuffer: 8 * 1024 * 1024 });
  const rows = stdout.split('\n').flatMap((line) => {
    const m = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line);
    return m ? [{ pid: +m[1], ppid: +m[2], comm: m[3].trim() }] : [];
  });
  let count = 0;
  for (const pid of descendantAgyPids(rows, hostPid, binary)) {
    const info = await exec('/bin/ps', ['-ww', '-p', String(pid), '-o', 'command=']).catch(() => null);
    if (!info) continue;
    const kind = classifyAgyArgs(info.stdout.trim(), binary);
    if (kind === 'unsafe-or-unrecognized') throw Error('unexpected_child_argv');
    if (kind === 'guarded-acp') count++;
  }
  return count;
}
