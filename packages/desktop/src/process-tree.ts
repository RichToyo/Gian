import { execFileSync } from 'node:child_process';

/** One process in a tree snapshot. `started` (from `ps lstart`) guards
 *  against killing an unrelated process that later reuses the pid. */
export interface TreeProcess {
  pid: number;
  ppid: number;
  pgid: number;
  started: string;
}

export interface ProcessTreeOps {
  list(): TreeProcess[];
  /** pid, parent and full command line of every process. */
  commands(): Array<{ pid: number; ppid: number; command: string }>;
  kill(pid: number, signal: NodeJS.Signals): void;
  ownPgid: number;
}

/** Parse `ps -axo pid=,ppid=,command=` output. */
export function parseCommandList(output: string): Array<{ pid: number; ppid: number; command: string }> {
  const processes: Array<{ pid: number; ppid: number; command: string }> = [];
  for (const line of output.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (match) processes.push({ pid: Number(match[1]), ppid: Number(match[2]), command: match[3]! });
  }
  return processes;
}

/** Parse `ps -axo pid=,ppid=,pgid=,lstart=` output. */
export function parseProcessList(output: string): TreeProcess[] {
  const processes: TreeProcess[] = [];
  for (const line of output.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (!match) continue;
    processes.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      pgid: Number(match[3]),
      started: match[4]!.replace(/\s+/g, ' '),
    });
  }
  return processes;
}

let cachedPgid: number | null = null;

function systemOps(): ProcessTreeOps {
  return {
    list: () => parseProcessList(execFileSync('/bin/ps', ['-axo', 'pid=,ppid=,pgid=,lstart='], {
      encoding: 'utf8',
      timeout: 3_000,
      env: { ...process.env, LC_ALL: 'C' },
    })),
    commands: () => parseCommandList(execFileSync('/bin/ps', ['-axo', 'pid=,ppid=,command='], {
      encoding: 'utf8',
      timeout: 3_000,
      maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, LC_ALL: 'C' },
    })),
    kill: (pid, signal) => { process.kill(pid, signal); },
    // Looked up on first use: no `ps` while the app module loads.
    get ownPgid() {
      cachedPgid ??= currentPgid();
      return cachedPgid;
    },
  };
}

function currentPgid(): number {
  try {
    const own = parseProcessList(execFileSync('/bin/ps', ['-o', 'pid=,ppid=,pgid=,lstart=', '-p', String(process.pid)], {
      encoding: 'utf8',
      timeout: 3_000,
      env: { ...process.env, LC_ALL: 'C' },
    }));
    return own[0]?.pgid ?? process.pid;
  } catch {
    return process.pid;
  }
}

/** Every descendant of `rootPid` (not the root itself), parents first. */
export function descendantsOf(rootPid: number, processes: TreeProcess[]): TreeProcess[] {
  const children = new Map<number, TreeProcess[]>();
  for (const entry of processes) {
    const list = children.get(entry.ppid) ?? [];
    list.push(entry);
    children.set(entry.ppid, list);
  }
  const result: TreeProcess[] = [];
  const queue = [...(children.get(rootPid) ?? [])];
  const seen = new Set<number>([rootPid]);
  while (queue.length > 0) {
    const next = queue.shift()!;
    if (seen.has(next.pid)) continue;
    seen.add(next.pid);
    result.push(next);
    queue.push(...(children.get(next.pid) ?? []));
  }
  return result;
}

/**
 * The managed Host's process tree: Proxies (each in its own process group),
 * the Agent CLIs under them, and terminal shells. Snapshot it while the Host
 * is alive — once the Host is gone its children are re-parented to launchd
 * and can no longer be found by walking the tree.
 */
export class ManagedHostProcessTree {
  private readonly known = new Map<number, TreeProcess>();

  constructor(private readonly ops: ProcessTreeOps | null = process.platform === 'win32' ? null : systemOps()) {}

  /** Remember the Host's current descendants (merged with earlier snapshots). */
  snapshot(rootPid: number | undefined): number {
    if (!this.ops || !rootPid) return this.known.size;
    try {
      for (const entry of descendantsOf(rootPid, this.ops.list())) this.known.set(entry.pid, entry);
    } catch {
      // ps unavailable: the Host's own cleanup is the only cleanup.
    }
    return this.known.size;
  }

  /**
   * SIGKILL every remembered descendant that is still the same process,
   * including the process groups it leads (Proxies run detached, so their
   * Agent CLIs share the Proxy's group). Returns the pids it signalled.
   */
  reap(): number[] {
    if (!this.ops || this.known.size === 0) return [];
    let alive: Map<number, TreeProcess>;
    try {
      alive = new Map(this.ops.list().map(entry => [entry.pid, entry]));
    } catch {
      return [];
    }
    const killed: number[] = [];
    for (const entry of this.known.values()) {
      const current = alive.get(entry.pid);
      if (!current || current.started !== entry.started) continue;
      if (current.pgid === current.pid && current.pgid !== this.ops.ownPgid) {
        try { this.ops.kill(-current.pgid, 'SIGKILL'); } catch { /* group already gone */ }
      }
      try { this.ops.kill(current.pid, 'SIGKILL'); } catch { /* already gone */ }
      killed.push(current.pid);
    }
    this.known.clear();
    return killed;
  }

  /**
   * Stop Hosts of this app that lost their desktop parent (a force-quit or
   * crash of an older Gian left them running, re-parented to launchd, with
   * their shells and Agents) along with everything under them. A Host is
   * only ever started by the desktop app, so an orphan with this exact
   * command line is never serving anyone. Returns the orphaned Host pids.
   */
  reapOrphanedHosts(hostCommand: string): number[] {
    if (!this.ops) return [];
    const orphans: number[] = [];
    const matches = (entry: { pid: number; ppid: number; command: string }) =>
      entry.ppid === 1 && entry.pid !== process.pid && entry.command === hostCommand;
    try {
      const candidates = this.ops.commands().filter(matches);
      if (!candidates.length) return [];
      // Taking the tree snapshot can outlive the original Host. Recheck
      // ownership before retaining descendants or signalling the root PID.
      const processes = this.ops.list();
      const current = new Set(this.ops.commands().filter(matches).map(entry => entry.pid));
      for (const { pid } of candidates) {
        if (!current.has(pid)) continue;
        for (const entry of descendantsOf(pid, processes)) this.known.set(entry.pid, entry);
        orphans.push(pid);
      }
    } catch {
      return [];
    }
    for (const pid of orphans) {
      try { this.ops.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
    }
    if (orphans.length > 0) this.reap();
    return orphans;
  }
}
