/**
 * `&facts=1|none` (0.8.8): a Host that keeps facts, with some of Inbox's, or
 * none yet. It takes new ones, corrections and forgetting (test/fixtures/
 * memory-claims-host.ts). `window.factsHost` is that Host, so a check can
 * change a fact as another window would. All of it is made up.
 */
import { FactsHost } from '../../test/fixtures/memory-claims-host.js';

export function setUpFactsSeed(scene: string | null): { respond(url: string, init: RequestInit | undefined): Response | undefined } | null {
  if (scene === null) return null;
  const host = new FactsHost(['inbox']);
  const day = (at: string) => `${at}T09:30:00.000000000Z`;
  if (scene !== 'none') {
    const thursday = host.add({ subject: 'Release day', scope: 'project:acme-web', kind: 'decision', content: 'acme-web ships on Thursdays.', effective_at: day('2026-10-05'), source_path: 'notes/release-checklist.md' });
    const monday = host.add({ subject: 'Release day', scope: 'project:acme-web', kind: 'decision', content: 'acme-web ships on Mondays and Thursdays.', effective_at: day('2026-11-09'), supersedes_claim_id: thursday.id, source_path: 'MEMORY.md' });
    host.add({ subject: 'Release day', scope: 'project:acme-web', kind: 'decision', content: 'acme-web ships on Mondays and Thursdays, never after 16:00.', effective_at: day('2026-12-07'), supersedes_claim_id: monday.id, source_path: 'MEMORY.md' });
    host.add({ subject: 'Reports', kind: 'preference', content: 'One summary a day is enough, in plain English and without tables.', effective_at: day('2026-12-10') });
    host.add({ subject: 'Slow test run', scope: 'project:acme-web', kind: 'status', content: 'The WebKit run takes twice as long as the others since the last update.', effective_at: day('2026-12-02'), confidence: 0.6, source_session_id: 'cart' });
    const old = host.add({ subject: 'Freeze', kind: 'status', content: 'Nothing ships in the last week of November.', effective_at: day('2026-11-20') });
    host.answer('POST', `/api/pa/bots/inbox/claims/${old.id}/forget`, {});
  }
  (window as unknown as { factsHost?: FactsHost }).factsHost = host;
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  return {
    respond(url, init) {
      if (url === '/api/capabilities') return json({ version: '0.8.8', features: { agentLaunch: true, themeSkins: true, agentSwitch: true, memoryClaims: true } });
      const reply = host.answer(init?.method ?? 'GET', url, typeof init?.body === 'string' ? JSON.parse(init.body) : null);
      return reply && reply !== 'offline' ? json(reply.body, reply.status) : undefined;
    },
  };
}
