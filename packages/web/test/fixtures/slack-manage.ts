/**
 * What a real Host answered that manages Slack (slack-manage-host.json: Host of
 * v0.8.6 with a made-up Slack), for tests. `playHost` answers a request with the
 * recorded one of that name and keeps what was asked.
 */
import { vi } from 'vitest';
import type { SlackBridgeStatus, SlackManagementWarning } from '../../src/api.js';
import recorded from './slack-manage-host.json';

export type Recorded = keyof typeof recorded;
type Answer = { status: number; answer: unknown };

const of = (key: Recorded): Answer => structuredClone(recorded[key]) as Answer;
export const answer = <T>(key: Recorded): T => of(key).answer as T;

/** The status under that name, with what a test changes. */
export type StatusName = { [Key in Recorded]: Key extends `status.${infer Name}` ? Name : never }[Recorded];
export const statusOf = (name: StatusName, change: Partial<SlackBridgeStatus> = {}): SlackBridgeStatus => ({ ...answer<SlackBridgeStatus>(`status.${name}`), ...change });
/** The refusal in it. */
export const warningIn = (name: StatusName): SlackManagementWarning => statusOf(name).managementWarning!;
/** A Host from before v0.8.6: the same bridge, and nothing said about managing. */
export const olderStatus = (change: Partial<SlackBridgeStatus> = {}): SlackBridgeStatus => {
  const { primaryManifestAudit: _audit, managementWarning: _warning, ...status } = statusOf('running', change);
  return status;
};

type Reply = Recorded | Answer | ((body: unknown) => Recorded | Answer);
export interface PlayedHost {
  requests: Array<{ method: string; path: string; body: unknown }>;
  /** What was asked with this method, as `path` or `path body`. */
  sent: (method: string) => string[];
  /** Its status from now on. */
  status: SlackBridgeStatus | null;
  routes: Record<string, Reply>;
}

/** `routes`: `METHOD path?query` → the name of a recorded answer, or one of the
 *  test's own. `status: null`: a Host without a bridge. */
export function playHost(status: SlackBridgeStatus | null, routes: Record<string, Reply> = {}): PlayedHost {
  const host: PlayedHost = {
    requests: [], status, routes,
    sent: method => host.requests.filter(one => one.method === method).map(({ path, body }) => (body === null ? path : `${path} ${JSON.stringify(body)}`)),
  };
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const method = (init.method ?? 'GET').toUpperCase();
    const path = String(input);
    const body: unknown = typeof init.body === 'string' ? JSON.parse(init.body) : null;
    host.requests.push({ method, path, body });
    if (path === '/api/capabilities') return Response.json({ features: { slackBridge: host.status !== null } });
    if (path === '/api/slack-bridge/status' && host.status) return Response.json(host.status);
    const reply = host.routes[`${method} ${path}`];
    const { status: code, answer: said } = !reply ? { status: 404, answer: { error: 'Not found' } } : pick(typeof reply === 'function' ? reply(body) : reply);
    return Response.json(said, { status: code });
  }));
  return host;
}
const pick = (reply: Recorded | Answer): Answer => (typeof reply === 'string' ? of(reply) : reply);
