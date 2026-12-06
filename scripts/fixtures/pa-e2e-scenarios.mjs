import { createRequire } from 'node:module';

// Use the same transport a Provider uses: session-scoped Host service, no test
// token, external account, or direct mutation of the PA's database.
const hostRequire = createRequire(new URL('../../packages/host/package.json', import.meta.url));
async function withTools(session, fn) {
  const service = session.gianService;
  if (!service) throw new Error('missing session MCP service');
  const url = new URL(service.url);
  if (
    url.protocol !== 'http:' ||
    url.hostname !== '127.0.0.1' ||
    url.port !== process.env.GIAN_HOST_PORT ||
    url.pathname !== '/internal/mcp'
  )
    throw new Error('refusing non-fixture MCP endpoint');
  const { Client } = hostRequire('@modelcontextprotocol/sdk/client/index.js');
  const { StreamableHTTPClientTransport } = hostRequire('@modelcontextprotocol/sdk/client/streamableHttp.js');
  const client = new Client({ name: 'pa-fixture', version: '1' });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(url, { requestInit: { headers: service.headers } }),
    );
    await fn(async (name, args) => {
      const result = await client.callTool({ name, arguments: args });
      if (result.isError || !result.structuredContent?.ok) {
        throw new Error(name + ': ' + (result.structuredContent?.error?.message ?? 'rejected'));
      }
      return result.structuredContent.data;
    });
  } finally {
    await client.close();
  }
}

export function runPaFixture(session, name, text, helpers) {
  if (process.env.GIAN_E2E_ISOLATED !== '1' || process.env.GIAN_E2E_PROXY_MOCK !== '1') return false;
  const { emitText, finishTurn, failTurn } = helpers;
  const turn = session.activeTurn;
  const stillRunning = () => session.activeTurn === turn;
  const say = (value) => {
    if (!stillRunning()) return;
    emitText(session, 'pa-' + turn.turnId, value);
    finishTurn(session);
  };
  const problem = (error) => {
    if (stillRunning()) failTurn(session, String(error.message ?? error));
  };
  if (name === 'pa-worker-wait') {
    // Test releases this turn via the fixture control socket after the client
    // disconnects. Nothing in the web or Host code knows that it is a mock.
    session.paAwaitingRelease = true;
    return true;
  }
  if (name === 'pa-start' && !session.paStarted) {
    session.paStarted = true;
    void withTools(session, async (call) => {
      const request = { difficulty: 'standard', model: 'mock-sonnet', effort: 'high' };
      const { candidates } = await call('pa.routes', request);
      if (!candidates?.length) throw new Error('missing candidate');
      const worker = await call('pa.delegate', {
        ...request,
        title: 'Investigate failing check',
        spec: '/mock pa-worker-wait',
        reason: 'Evidence inspection before making edits',
        idempotency_key: 'pa-delegate-' + turn.turnId,
      });
      session.paWorker = worker.session_id;
      await call('pa.deadline', {
        assignment_id: worker.assignment_id,
        note: 'Check unfinished analysis',
        due_at: new Date(Date.now() + 120_000).toISOString(),
        idempotency_key: 'pa-deadline-' + turn.turnId,
      });
      say('Investigation dispatched; PA will report when the Worker finishes.');
    }).catch(problem);
    return true;
  }
  if (name === 'pa-restrict' && session.paWorker) {
    void withTools(session, async (call) => {
      await call('session.send', {
        session_id: session.paWorker,
        text: 'Do not edit code: fixture constraint X7.',
        busy: 'steer',
        idempotency_key: 'pa-restrict-' + turn.turnId,
      });
      say('Constraint forwarded to the original Worker.');
    }).catch(problem);
    return true;
  }
  if ((name === 'pa-remind' || name === 'pa-restart') && !session.paReminder) {
    session.paReminder = true;
    void withTools(session, async (call) => {
      await call('pa.deadline', {
        due_at: new Date(Date.now() + (name === 'pa-restart' ? 8000 : 1800)).toISOString(),
        note: 'pa-fixture-reminder',
        idempotency_key: 'pa-reminder-' + turn.turnId,
      });
      say('Reminder registered.');
    }).catch(problem);
    return true;
  }
  if (session.paStarted && /worker\.completed/.test(text)) {
    // Do not report mock evidence unless the worker's actual result reached
    // this main turn. The browser verifies that receipt separately.
    if (!text.includes('PA_EVIDENCE_X31')) {
      say('Worker result missing its evidence.');
      return true;
    }
    const summary = 'Worker evidence PA_EVIDENCE_X31 confirms the check failed; no code was changed.';
    void withTools(session, async (call) => {
      await call('pa.finish', { summary, idempotency_key: 'pa-accept-' + turn.turnId });
      say(summary);
    }).catch(problem);
    return true;
  }
  if (text.includes('pa-fixture-reminder') && text.includes('timer.due')) {
    say('PA reminder received; this is a follow-up, not a new job.');
    return true;
  }
  if (text.includes('connector.fixture-result') && text.includes('X31_GREEN')) {
    say('Fixture connector reports check X31 is green.');
    return true;
  }
  return false;
}
