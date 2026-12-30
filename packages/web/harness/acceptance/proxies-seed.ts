/**
 * `&proxies=<scenario>` (0.8.2 WS-4a): the on-demand Proxy states of the
 * Agents mockup (docs/releases/0.8.2/design/mockups/agents.html, `px-*`)
 * through the fixture Proxies adapter (harness/fixtures/proxy-fixtures.ts), until
 * feat/0.8.2-proxy-download-mode is on the base. Use with `&agents=seed`.
 * Items follow the contract @ dc657e18: `downloading`, `verifying` and
 * `updating` come back from `installation.operation` as a reload sees them,
 * and installed Claude Code names `installation.previousVersion` (0.7.4, or
 * 0.8.0 for `rollback`); Codex has none, so it offers no Roll back.
 *
 * `&proxies=third-party` (0.8.3 WS-2) adds an installed Proxy the app ships
 * no logo for, with no homepage.
 *
 * `&launch=off` answers `/api/capabilities` without launch support (V15).
 * `&agentstate=v3|v6` sets the seeded Codex (work) runtime to V3 (too old) or
 * makes its "Check" hang (V6). WS-4c: `&agentstate=v2` finds it at an
 * unverified 0.53.0 (V2), `&agentstate=ok` at a verified 0.51.2; the launch
 * editor's routes come from launch-seed.ts; `&launchstate=notset` seeds
 * Claude Code's secret without a value (WS-4c follow-up), and POST
 * /api/agents creates the copy Duplicate makes. The routes below answer before the Agents
 * seed: the Host capabilities (launch support on), each Agent's session
 * impact, and the seeded Agents with one running Claude Code session.
 * Sample data only.
 */
import type { UserAgentStatus } from '@gian/shared';
import { configureProxiesApi } from '../../src/agents/proxy-adapter.js';
import { createFixtureProxiesApi, PROXY_SCENARIOS, type ProxyScenario } from '../fixtures/proxy-fixtures.js';
import { seededAgents } from './agents-seed.js';
import { setUpLaunchSeed } from './launch-seed.js';

const NEVER = new Promise<Response>(() => undefined);

export interface ProxiesSeed {
  respond(url: string, init?: RequestInit): Promise<Response> | undefined;
}

export function setUpProxiesSeed(params: URLSearchParams, agentsScene: string | null): ProxiesSeed | null {
  const scenario = params.get('proxies') as ProxyScenario | null;
  const agentState = params.get('agentstate');
  const launchOff = params.get('launch') === 'off';
  // The Agents page reads Proxies through the adapter: any Agents scene uses
  // the fixture (`installed` unless `&proxies=` names another scenario).
  if (!agentsScene && !scenario && !agentState && !launchOff) return null;
  const known = scenario && (PROXY_SCENARIOS as readonly string[]).includes(scenario) ? scenario : 'installed';
  configureProxiesApi(createFixtureProxiesApi({
    scenario: known,
    holdUninstall: known === 'uninstalling',
    // Slow enough that a shot catches a running install; never fails on its own.
    stepMs: 1200,
  }));

  // Agents created here (Launch › Duplicate), in creation order.
  const created: UserAgentStatus[] = [];
  const agents = (): UserAgentStatus[] => [...(agentsScene === 'empty' ? [] : seededAgents()), ...created].map(agent => {
    let next: UserAgentStatus = { ...agent, runningSessionCount: agent.id === 'ag-claude' ? 1 : 0 };
    if (agent.id === 'ag-claude' && known === 'catalog-error') {
      next = { ...next, plugin: { ...next.plugin, state: 'missing', version: null } };
    }
    if (agent.id === 'ag-codex' && agentState === 'v3') {
      next = {
        ...next,
        ready: false,
        cli: { state: 'outdated', path: '/opt/tools/codex-wrapper.sh', version: '0.44.0', verifiedVersions: ['0.51.2'], source: 'override' },
      };
    }
    if (agent.id === 'ag-codex' && (agentState === 'v2' || agentState === 'ok')) {
      next = {
        ...next,
        ready: true,
        cli: { state: 'ready', path: '/opt/tools/codex-wrapper.sh', version: agentState === 'v2' ? '0.53.0' : '0.51.2', verifiedVersions: ['0.51.2'], source: 'override' },
      };
    }
    return next;
  });
  const launch = setUpLaunchSeed(agents, { holdProbe: agentState === 'v6', notSet: params.get('launchstate') === 'notset' });
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  return {
    respond(url, init) {
      const method = init?.method ?? 'GET';
      const path = url.split('?')[0]!;
      // `&launch=off` plays a Host without launch support (V15).
      if (method === 'GET' && path === '/api/capabilities') return Promise.resolve(json({ version: '0.8.2', features: { agentLaunch: !launchOff, themeSkins: true } }));
      if (method === 'GET' && path === '/api/agents') return Promise.resolve(json({ agents: agents() }));
      if (method === 'POST' && path === '/api/agents') {
        const input = JSON.parse(String(init?.body ?? '{}')) as { name?: string; pluginId?: string };
        const source = agents().find(agent => agent.pluginId === input.pluginId);
        if (!source) return Promise.resolve(json({ error: 'unknown provider' }, 400));
        const copy: UserAgentStatus = { ...source, id: `${source.id}-copy`, name: input.name ?? `${source.name} copy`, launch: undefined, runningSessionCount: 0 };
        created.push(copy);
        return Promise.resolve(json({ agent: copy }));
      }
      const impact = /^\/api\/agents\/([^/]+)\/impact$/.exec(path);
      if (method === 'GET' && impact) {
        const id = decodeURIComponent(impact[1]!);
        const count = agents().find(agent => agent.id === id)?.runningSessionCount ?? 0;
        return Promise.resolve(json({ agentId: id, runningSessionCount: count, runningSessionIds: [] }));
      }
      // A custom runtime path probes as a verified Claude Code 2.1.40.
      const probe = /^\/api\/proxies\/([^/]+)\/runtime\/probe$/.exec(path);
      if (method === 'POST' && probe) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { path?: string };
        const selected = body.path ?? '';
        return Promise.resolve(json({
          pluginId: decodeURIComponent(probe[1]!), pluginVersion: '0.8.0', selectedPath: selected, availableActions: ['create_agent'],
          profile: { id: 'rp-probe', agentId: null, pluginId: decodeURIComponent(probe[1]!), runtimeId: null, path: selected, version: '2.1.40',
            configHome: null, contentFingerprint: null, verifiedVersions: ['2.1.40'], verification: 'verified' },
        }));
      }
      if (agentState === 'v6' && method === 'POST' && /^\/api\/agents\/[^/]+\/check-runtime$/.test(path)) return NEVER;
      if (!launchOff) return launch.respond(url, init);
      return undefined;
    },
  };
}
