/**
 * `&delegation=<scenario>` (v0.8.8): Settings › Delegation on a Host that says
 * what the real one said (test/fixtures/routing-host.json), with nine made-up
 * agents. The Host is `window.delegationHost`.
 *
 *   defaults   nobody said anything about any agent
 *   all        every field of Atlas, Cedar off with a reason, Grove without one
 *   one, none  only Atlas is left, or no agent at all
 *   long       the longest texts and as many tags as fit
 *   unknown    Atlas has a field that this version doesn't know
 *   older      a Host from before it
 *   broken, offline   the list can't be read
 *   refused, gone, save-broken, save-offline   a save is refused, comes for an
 *              agent that was deleted meanwhile, fails, or doesn't get there
 *   nobody     no agent can take any work
 */
import { ROUTING_ANSWERS, RoutingHost } from '../../test/fixtures/routing-host.js';

export function setUpDelegationSeed(scenario: string | null): { respond: (url: string, init?: RequestInit) => Promise<Response> | null } | null {
  if (!scenario) return null;
  const host = new RoutingHost(scenario === 'defaults' ? 'defaults' : 'all');
  if (scenario === 'one') host.keep('ag-atlas');
  if (scenario === 'none') host.keep();
  if (scenario === 'long') {
    host.change('ag-atlas', { planLabel: 'A plan with a name that goes on '.repeat(16).trim(), specialties: Array.from({ length: 32 }, (_, n) => `${'long-tag-'.repeat(n % 7)}${n}`) });
    host.change('ag-cedar', { exclusionReason: 'Kept'.repeat(128) });
    host.agents = host.agents.map(agent => (agent.id === 'ag-birch' ? { ...agent, name: 'Birch with a name that is much longer than its row '.repeat(3).trim() } : agent));
  }
  if (scenario === 'unknown') host.change('ag-atlas', { region: 'north' } as object);
  if (scenario === 'broken' || scenario === 'nobody') host.state = scenario;
  if (scenario === 'older') { host.state = 'older'; host.features = {}; }
  (window as unknown as { delegationHost: RoutingHost }).delegationHost = host;
  return {
    respond(url, init) {
      const routing = url.startsWith('/api/pa/rout');
      const saves = routing && init?.method === 'PUT';
      if ((routing && scenario === 'offline') || (saves && scenario === 'save-offline')) return Promise.reject(new TypeError('Failed to fetch'));
      if (saves && scenario === 'refused') return Promise.resolve(Response.json(ROUTING_ANSWERS['bad-weight']!.body, { status: 400 }));
      if (saves && scenario === 'gone') host.keep(...host.agents.map(({ id }) => id).filter(id => !url.endsWith(id)));
      if (saves && scenario === 'save-broken') return Promise.resolve(Response.json(ROUTING_ANSWERS['broken-put']!.body, { status: 500 }));
      const answer = host.respond(url, init);
      return answer && Promise.resolve(answer);
    },
  };
}
