/**
 * `&answers=<state>` (v0.8.6): Inbox's DM on a Host that keeps where each
 * answer stands, with a message in that state: `working`, `firstReply`,
 * `posting`, `waiting`, `paused`, `quota`, `answered`, `failed`, `expired`,
 * `cancelled`, or `all` of them below each other; `plain` is a conversation
 * where nobody turned anything on, and the bot is paused now. Messages,
 * receipts and rows have the form of the Host's own answers
 * (test/fixtures/answer-requests.json). Retry works: the message is at work
 * again, and answered three seconds later.
 *
 * `&firstreply=<case>`: the setting for all bots, and Inbox's own choice:
 * `off`, `on`, `strict`, `model`, `best`, with a model and thinking of its
 * agent (`agy`, `family`, `inmodel`, `kimi`, `nolevel`), or why it can't
 * (`unsupported`, `agentoff`, `paused`, `mismatch`, `invalid`, `unverified`,
 * `ineligible`, `nottold`, `nothere`). `old` plays a Host without all of it. The whole bot is one of
 * that agent: its session, models, thinking and approval too.
 */
import offers from '../../test/fixtures/first-reply-offers.json' with { type: 'json' };
import { seededAgents } from './agents-seed.js';

type Raw = Record<string, unknown>;
const DM = 'inbox-dm';
const FAILED = 'The agent stopped answering while it ran the tests.';
const TOO_OLD = "this message didn't reach the assistant before Gian ended, and by now it is too old to be answered by itself";

interface State {
  ask: string; state: string; delivery: string; phase: string;
  /** Minutes ago. */
  ago: number;
  reason?: string; ack?: boolean; retry?: boolean; error?: string; summary?: string;
  says?: string[];
}
const FIRST = 'On it. I’ll start with the failed runs from last night.';
const STATES: Record<string, State> = {
  answered: { ask: 'How many runs failed last night?', state: 'answered', delivery: 'done', phase: 'done', ago: 42, ack: true, says: [FIRST, 'Two of 16: checkout on WebKit, and the nightly import.'] },
  noFirst: { ask: 'How many runs failed last night?', state: 'answered', delivery: 'done', phase: 'done', ago: 42, says: ['Two of 16: checkout on WebKit, and the nightly import.'] },
  cancelled: { ask: 'Rerun all of them, please.', state: 'cancelled', delivery: 'cancelled', phase: 'failed', ago: 38 },
  expired: { ask: 'Is the import job healthy again?', state: 'expired', delivery: 'failed', phase: 'failed', ago: 34, retry: true, reason: 'too_old', error: TOO_OLD, summary: TOO_OLD },
  failed: { ask: 'Then run the checkout tests once more.', state: 'failed', delivery: 'failed', phase: 'failed', ago: 30, retry: true, reason: 'turn_failed', error: FAILED, summary: 'failed',
    says: ['I couldn\'t finish this because Claude Code stopped with an error. Press Retry to try again.'] },
  posting: { ask: 'What does the release still need?', state: 'posting', delivery: 'working', phase: 'working', ago: 3 },
  working: { ask: 'Which of the two is older?', state: 'running', delivery: 'working', phase: 'working', ago: 2 },
  firstReply: { ask: 'Write the report about last night, please.', state: 'running', delivery: 'working', phase: 'working', ago: 1, ack: true, says: [FIRST] },
  waiting: { ask: 'And one line for the changelog.', state: 'queued', delivery: 'accepted', phase: 'picked_up', ago: 1 },
  paused: { ask: 'Look at the flaky test when you are back.', state: 'held', delivery: 'accepted', phase: 'picked_up', ago: 1, reason: 'paused' },
  quota: { ask: 'Then compare both weeks.', state: 'held', delivery: 'accepted', phase: 'picked_up', ago: 1, reason: 'quota', says: ['Claude Code is out of quota. I\'ll answer this when it has quota again, probably at 14:30.'] },
};
const STORED: Record<string, string> = { queued: 'main_queued', running: 'main_running', answered: 'done' };

/** One bot and the setting, by case. An agent of its own is in `agentId`. */
const FRONT: Record<string, Raw> = {
  off: { mode: 'off', state: 'off', override: false, enforcement: 'strict' },
  on: { mode: 'ack', state: 'ready', override: false, enforcement: 'strict' },
  strict: { mode: 'ack', state: 'ready', override: true, enforcement: 'strict' },
  model: { mode: 'ack', state: 'ready', override: true, enforcement: 'strict', model: 'opus', effort: 'xhigh' },
  best: { mode: 'ack', state: 'ready', override: true, enforcement: 'best_effort', agentId: 'codex', model: 'gpt-5.5-mini', effort: 'high' },
  agy: { mode: 'ack', state: 'ready', override: true, enforcement: 'best_effort', agentId: 'io.gian.antigravity', model: 'gemini-3.1-pro', effort: 'high' },
  // This family has no low thinking: nothing chosen is medium here.
  family: { mode: 'ack', state: 'ready', override: true, enforcement: 'best_effort', agentId: 'io.gian.antigravity', model: 'gemini-3-flash' },
  nothinking: { mode: 'ack', state: 'ready', override: true, enforcement: 'best_effort', agentId: 'kimi', model: 'kimi-lite' },
  inmodel: { mode: 'ack', state: 'ready', override: true, enforcement: 'best_effort', agentId: 'io.gian.antigravity', model: 'gemini-2.5-flash-high' },
  kimi: { mode: 'ack', state: 'ready', override: true, enforcement: 'best_effort', agentId: 'kimi', model: 'kimi-k3', effort: 'high' },
  kimioff: { mode: 'ack', state: 'ready', override: true, enforcement: 'best_effort', agentId: 'kimi' },
  nottold: { mode: 'ack', state: 'configured', stateReason: 'unverified', override: true, enforcement: '', agentId: 'kimi' },
  unsupported: { mode: 'ack', state: 'configured', stateReason: 'unsupported_agent', override: false, enforcement: '', agentId: 'grok' },
  agentoff: { mode: 'ack', state: 'configured', stateReason: 'unsupported_agent', override: true, enforcement: '' },
  paused: { mode: 'ack', state: 'configured', stateReason: 'paused', override: true, enforcement: 'strict' },
  // Its next turn is Codex's, its conversation is still Claude Code's.
  mismatch: { mode: 'ack', state: 'configured', stateReason: 'agent_mismatch', override: true, enforcement: '', agentId: 'codex' },
  // Chosen when the agent still listed it.
  invalid: { mode: 'ack', state: 'configured', stateReason: 'invalid_settings', override: true, enforcement: 'strict', model: 'claude-sonnet-4-5', effort: 'low' },
  unverified: { mode: 'ack', state: 'configured', stateReason: 'unverified', override: true, enforcement: '' },
  ineligible: { mode: 'ack', state: 'configured', stateReason: 'ineligible_proxy', override: true, enforcement: 'best_effort', agentId: 'kimi' },
  nothere: { mode: 'ack', state: 'configured', stateReason: 'request_path_disabled', override: true, enforcement: '' },
};
const select = (id: string, displayName: string, binding: string, choices: Array<[string, string]>) => ({
  id, displayName, binding, control: 'select', required: true, defaultValue: choices[0]![0], choices: choices.map(([value, name]) => ({ value, displayName: name })) });
/** What the agents offer, in the form of their own connectors: a list, and that of one model where the connector can be asked for it. */
interface Offer { catalogRevision?: string; configOptions: Raw[]; specialCatalogs: Raw }
const OFFERS: Record<string, { name: string; model: string; effort: string | null; approval: string | null; list: Offer; resolve?: Record<string, Offer> }> = {
  claude: { name: 'Claude Code', model: 'opus', effort: 'high', approval: 'ask', ...offers.claude },
  codex: { name: 'Codex', model: 'gpt-5.5', effort: 'medium', approval: 'ask', list: offers.codex.list },
  'io.gian.antigravity': { name: 'Antigravity', model: 'gemini-3.1-pro', effort: 'high', approval: null, ...offers['io.gian.antigravity'] },
  kimi: { name: 'Kimi', model: 'kimi-k2.5', effort: 'on', approval: null, ...offers.kimi },
  grok: { name: 'Grok', model: 'grok-4.6', effort: null, approval: null, list: { specialCatalogs: { model: 'model', thinking: 'reasoning_effort' }, configOptions: [
    select('model', 'Model', 'turn', [['grok-4.6', 'Grok 4.6'], ['grok-fast', 'Grok Fast']]), select('reasoning_effort', 'Thinking', 'turn', [['high', 'High'], ['low', 'Low']])] } },
};
/** How each of them asks before it acts. */
const APPROVAL: Record<string, Array<[string, string]>> = {
  claude: [['ask', 'Ask'], ['auto', 'Auto']], codex: [['ask', 'Ask for approval'], ['auto', 'Approve for me'], ['full-access', 'Full access']],
  'io.gian.antigravity': [['default', 'Default'], ['auto', 'Auto']], kimi: [['manual', 'Manual'], ['yolo', 'Yolo'], ['auto', 'Auto']], grok: [['default', 'Default'], ['auto', 'Auto'], ['always_approve', 'Always approve']],
};

/** `sessions`: those of the harness, where the bot has its own. */
export function setUpAnswersSeed(params: URLSearchParams, tell: (frame: unknown) => void, sessions: readonly object[]): void {
  const which = params.get('answers'), choice = params.get('firstreply');
  if (!which && !choice) return;
  const old = choice === 'old', now = Date.now(), at = (ago: number) => new Date(now - ago * 60_000).toISOString();
  const shown = which === 'all' ? Object.keys(STATES).filter(name => name !== 'noFirst') : which === 'plain' ? ['noFirst', 'expired', 'failed', 'paused'] : ['answered', ...(which && which !== 'answered' ? [which] : [])];
  const states = new Map((which ? shown : []).map(name => [name, { ...STATES[name]!, epoch: 1, updated: at(STATES[name]!.ago) }]));
  const settings: Raw = { pa_front_mode: choice && ['on', 'unsupported', 'nothere'].includes(choice) ? 'ack' : 'off' };
  const front: Raw = { model: '', effort: '', agentId: 'claude', stateReason: '', ...FRONT[choice ?? 'off'] };
  Object.assign(front, { provider: front.agentId, eligible: front.stateReason === '' });
  const waits = choice === 'mismatch', runs = waits ? 'claude' : String(front.agentId), offer = OFFERS[runs]!;
  const own = (sessions as Raw[]).find(session => session.id === 'inbox-session');
  if (choice && own) Object.assign(own, { executor: runs, agent_id: runs, agent_name: offer.name, model: offer.model, thinking_effort: offer.effort, approval_mode: offer.approval });

  const row = (name: string) => {
    const one = states.get(name)!;
    return { id: `request-${name}`, conversation_id: DM, root_id: '', message_id: `ask-${name}`, bot_id: 'inbox', epoch: one.epoch, state: one.state, request_state: STORED[one.state] ?? one.state,
      ack_state: one.ack ? 'sent' : 'skipped', enforcement: one.ack ? 'strict' : '', retryable: !!one.retry, error_summary: one.summary ?? '', updated_at: one.updated };
  };
  const receipt = (name: string) => {
    const one = states.get(name)!;
    return { message_id: `ask-${name}`, bot_member_id: 'bot_inbox', phase: one.phase, dispatch: null, queue_position: null, updated_at: one.updated, ...(one.error ? { status_detail: one.error } : {}),
      request: { id: `request-${name}`, epoch: one.epoch, state: STORED[one.state] ?? one.state, ...(one.reason ? { reason: one.reason } : {}), retry: !!one.retry } };
  };
  const history = (page: Raw) => {
    let seq = 1;
    const post = (id: string, author: Raw, text: string, ago: number, deliveries?: Raw[]) => ({ attachments: [], author, clientMsgId: id, createdAt: now - ago * 60_000, ...(deliveries ? { deliveries } : {}),
      deliveryState: 'sent', id, kind: 'post', mentionedBotIds: [], seq: seq += 1, summary: { hasUnreadReplies: false, latestReply: null, replyCount: 0 }, text });
    const items = [...states].flatMap(([name, one]) => [
      post(`ask-${name}`, { id: 'owner', kind: 'owner', name: 'Owner' }, one.ask, one.ago, [{ botId: 'inbox', state: one.delivery, ...(one.error ? { error: one.error, dispatchId: 'im-receipt:bot_inbox' } : {}) }]),
      ...(one.says ?? []).map((text, index) => post(`said-${name}-${index}`, { id: 'inbox', kind: 'bot', name: 'Inbox' }, text, one.ago)),
    ]);
    return { ...page, items, nextCursor: null, newerCursor: null, deliveredThrough: seq, readThrough: seq, revision: Number(page.revision) + states.size };
  };
  const move = (name: string, change: Partial<State>) => {
    const one = states.get(name)!;
    Object.assign(one, { retry: false, error: undefined, reason: undefined, summary: undefined, updated: new Date().toISOString() }, change);
    tell({ type: 'pa.request.updated', ...row(name) });
    tell({ type: 'im:changed', scope: 'message', conversation_id: DM, revision: 1 });
  };

  const harness = window.fetch, json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input), method = init?.method ?? 'GET', body = typeof init?.body === 'string' ? JSON.parse(init.body) as Raw : {};
    if (url === '/api/pa/settings') {
      if (method === 'PUT') { settings.pa_front_mode = body.pa_front_mode; if (!front.override) Object.assign(front, { mode: body.pa_front_mode }); }
      return json({ workerStallMinutes: 15, ...(old ? {} : { ...settings, quickReplies: settings.pa_front_mode === 'ack', requestPathEnabled: choice !== 'nothere' }) });
    }
    const withFront = (bot: Raw) => (bot.id === 'inbox' && choice && !old ? { ...bot, agentId: front.agentId, front, ...(waits ? { pendingAgentId: front.agentId } : {}), ...(choice === 'paused' ? { pausedAt: 1 } : {}) } : bot);
    if (choice && url === '/api/pa/bots') {
      const page = await (await harness(input, init)).json() as { bots: Raw[]; agents: Raw[] };
      return json({ ...page, bots: page.bots.map(withFront), agents: Object.entries(OFFERS).map(([id, one]) => ({ id, name: one.name, pluginId: id, proxy: id, canRunBots: 'yes', enabled: id !== 'claude' || choice !== 'agentoff', defaults: { model: '' } })) });
    }
    if ((which === 'plain' || which === 'paused') && url === '/api/pa/bots') {
      const page = await (await harness(input, init)).json() as { bots: Raw[] };
      return json({ ...page, bots: page.bots.map(bot => (bot.id === 'inbox' ? { ...bot, paused: true, pausedAt: 1 } : bot)) });
    }
    if (choice && /^\/api\/agents(\?|$)/.test(url)) {
      return json({ agents: Object.entries(OFFERS).map(([id, one]) => ({ ...seededAgents()[0]!, id, name: one.name, proxy: id, executor: id, pluginId: id, proxyName: one.name, enabled: id !== 'claude' || choice !== 'agentoff' })) });
    }
    if (choice && url === '/api/capabilities') return json({ features: { agentLaunch: true, themeSkins: true, agentSwitch: true } });
    const proxy = choice ? /^\/api\/proxy\/([^/]+)\/(capabilities|models|catalog\/resolve)/.exec(url) : null, told = OFFERS[proxy?.[1] ?? ''];
    if (proxy && told) {
      if (choice === 'nottold') return json({ error: 'agent proxy not connected' }, 503);
      const model = (body.turnConfig as Raw | undefined)?.model as string | undefined, offer = (proxy[2] === 'catalog/resolve' && told.resolve?.[model ?? '']) || told.list;
      return json({ models: [], modes: [], slashCommands: [], input: [], capabilities: told.resolve ? { 'catalog.resolve': 1 } : {}, resolvedDefaults: { sessionConfig: {}, turnConfig: {} }, ...offer,
        configOptions: [...offer.configOptions, select('approval_mode', 'Approval', 'turn', APPROVAL[proxy[1]!]!)], specialCatalogs: { ...offer.specialCatalogs, approvalMode: 'approval_mode' } });
    }
    if (choice && url === '/api/pa/bots/inbox' && method === 'PATCH' && body.front) {
      const { mode, ...rest } = body.front as Raw;
      Object.assign(front, rest, mode === null ? { mode: settings.pa_front_mode, override: false } : mode ? { mode, override: true } : {});
      const page = await (await harness('/api/pa/bots')).json() as { bots: Raw[] };
      return json({ bot: withFront(page.bots.find(bot => bot.id === 'inbox')!) });
    }
    if (which && url === '/api/pa/channels') { // read to its end, as its history says
      const list = await (await harness(input, init)).json() as { items: Raw[] };
      return json({ ...list, items: list.items.map(one => (one.channelId === DM ? { ...one, unread: 0 } : one)) });
    }
    if (which && url.startsWith(`/api/pa/channels/${DM}/history`)) return json(history(await (await harness(input, init)).json() as Raw));
    if (which && !old && url.startsWith(`/api/im/conversations/${DM}/requests`)) return json({ requests: [...states.keys()].map(row).reverse() });
    if (which && url === `/api/im/conversations/${DM}/receipts`) {
      return json({ receipts: [...states.keys()].map(receipt), items: [...states].map(([name, one]) => ({ entryId: `ask-${name}`, botId: 'inbox', phase: one.phase })) });
    }
    const again = /^\/api\/im\/requests\/request-(\w+)\/retry$/.exec(url)?.[1];
    if (again && method === 'POST') {
      const one = states.get(again);
      if (!one?.retry || body.epoch !== one.epoch) return json({ error: 'request cannot be retried' }, 409);
      one.epoch += 1;
      // What the bot said about the run that failed stays in the conversation.
      move(again, { state: 'running', delivery: 'working', phase: 'working' });
      setTimeout(() => move(again, { state: 'answered', delivery: 'done', phase: 'done', says: [...one.says ?? [], 'It worked this time: all 46 checkout tests passed.'] }), 3000);
      return json({ id: `request-${again}`, epoch: one.epoch, state: 'main_queued', retry: false });
    }
    return harness(input, init);
  }) as typeof fetch;
}
