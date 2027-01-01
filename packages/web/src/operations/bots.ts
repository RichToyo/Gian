/**
 * UI Operation Layer: bot writes (0.7 bots). Every write the bots and
 * assistants UI makes under `/api/pa` is a registered `pending` operation;
 * the bots client (`bots/bots-client.ts`, `assistants/pa-client.ts`) runs
 * them by name and hands the caller the Host's answer, so its callers keep
 * awaiting a plain promise.
 *
 * The same write submitted twice while the first is in flight joins that
 * run (the dispatcher's same-entity guard). Entity keys therefore name the
 * write itself: a different message, answer or file content is a different
 * entity and runs on its own. No key starts with `session:`, `task:` or
 * `workspace:`, whose unknown outcomes the app reloads as its own entities.
 */
import type { ComposerSendFields } from '../im-composer/model.js';
import {
  answerPaBotAsk,
  type PaBotAskAnswer,
  cancelPaJobRequest,
  createPaBot,
  createPaBotConnector,
  deletePaBot,
  ensurePaBotConversation,
  setPaBotReaction,
  pausePaBot,
  rotatePaBotConnector,
  revokePaBotConnector,
  updatePaBotConnector,
  savePaBotMemoryFile,
  savePaQuickReplies,
  sendPaBotMessage,
  setPaBotFirstReply,
  updatePaBot,
} from '../api.js';
import { createOperationDispatcher, type OperationDispatcher } from './dispatcher.js';
import { once } from './once.js';
import { registry } from './registry.js';
import type { OperationStore } from './store.js';
import type { OperationName, OperationRun } from './types.js';

/** A short fingerprint of written content, so two different saves of one
 *  file or setting never join each other's run. */
function fingerprint(value: string): string {
  let hash = 5381;
  for (let index = 0; index < value.length; index += 1) hash = ((hash * 33) ^ value.charCodeAt(index)) >>> 0;
  return `${value.length}.${hash.toString(36)}`;
}

/** REST round-trips are normally quick; creating a bot also starts its
 *  conversation, which may take longer. Expiry means the outcome is
 *  unknown, never that it failed. */
const TIMEOUT_MS = 60_000;
const SLOW_TIMEOUT_MS = 120_000;

/** Registers a pending `/api/pa` write and returns its runner (also used by
 *  the 0.7.4 conversation writes, operations/conversations.ts). */
export function define<I, R>(
  name: OperationName,
  entityKey: (input: I) => string,
  execute: (input: I) => Promise<R>,
  timeoutMs = TIMEOUT_MS,
): (input: I) => Promise<R> {
  registry.register<I, R>(name, { policy: 'pending', entityKey, execute, timeoutMs });
  return input => perform<I, R>(name, input);
}

let binding: { dispatcher: OperationDispatcher; onUnknown: () => void } | null = null;
let fallback: OperationDispatcher | null = null;

/** The app's dispatcher runs bot writes, so they show among its runs; an
 *  unknown outcome asks the app to read the bots again. */
export function wireBotOperations(dispatcher: OperationDispatcher, onUnknown: () => void): () => void {
  const owner = { dispatcher, onUnknown };
  binding = owner;
  return () => { if (binding === owner) binding = null; };
}

/** The run once it has settled. Same as `waitForRunSettle`, kept here so
 *  the bots client does not load the React operation hooks (and with them
 *  every other domain's definitions) wherever it is imported. */
function settled(store: OperationStore, runId: string): Promise<OperationRun> {
  const done = (run: OperationRun | undefined) => run !== undefined && run.phase !== 'pending' && run.phase !== 'optimistic';
  const current = store.getRun(runId);
  if (done(current)) return Promise.resolve(current!);
  return new Promise(resolve => {
    const off = store.subscribe(() => {
      const run = store.getRun(runId);
      if (!done(run)) return;
      off();
      resolve(run!);
    });
  });
}

async function perform<I, R>(name: OperationName, input: I): Promise<R> {
  const owner = binding;
  // Surfaces rendered outside the app shell (tests, a detached page) still
  // run the registered operation, on a dispatcher of their own.
  const dispatcher = owner?.dispatcher ?? (fallback ??= createOperationDispatcher());
  const run = dispatcher.dispatch(name, input);
  const outcome = await settled(dispatcher.store, run.id);
  if (outcome.phase === 'confirmed') return outcome.result as R;
  if (outcome.phase === 'timed-out') {
    owner?.onUnknown();
    throw new Error('Gian did not hear back in time. The change may or may not have been made.');
  }
  throw new Error(outcome.error ?? 'The change could not be made.');
}

export const runCreateBot = define(
  'bot.create',
  (input: Parameters<typeof createPaBot>[0]) => `bots:create:${fingerprint(input.name)}`,
  createPaBot,
  SLOW_TIMEOUT_MS,
);

export const runEnsureBotConversation = define(
  'bot.ensureConversation',
  (input: { botId: string }) => `bot:${input.botId}`,
  input => ensurePaBotConversation(input.botId),
  SLOW_TIMEOUT_MS,
);

export const runSendBotMessage = define(
  'bot.sendMessage',
  (input: { botId: string; text: string; key: string; fields?: ComposerSendFields }) => `bot-message:${input.botId}:${input.key}`,
  input => sendPaBotMessage(input.botId, input.text, input.key, input.fields ?? {}),
);

export const runAnswerBotAsk = define(
  'bot.answerAsk',
  (input: { botId: string; askId: string; answer: PaBotAskAnswer }) => `bot-ask:${input.botId}:${input.askId}`,
  input => answerPaBotAsk(input.botId, input.askId, input.answer),
);

export const runUpdateBotName = define(
  'bot.updateName',
  (input: { botId: string; name: string }) => `bot:${input.botId}:name:${fingerprint(input.name)}`,
  input => updatePaBot(input.botId, { name: input.name }),
);

export const runUpdateBotInstructions = define(
  'bot.updateInstructions',
  (input: { botId: string; instructions: string }) => `bot:${input.botId}:instructions:${fingerprint(input.instructions)}`,
  input => updatePaBot(input.botId, { instructions: input.instructions }),
);

/** What Slack shows under its name (0.8.6); its instructions stay here. */
export const runUpdateBotDescription = define(
  'bot.updateDescription',
  (input: { botId: string; description: string }) => `bot:${input.botId}:description:${fingerprint(input.description)}`,
  input => updatePaBot(input.botId, { description: input.description }),
);

export const runSwitchBotAgent = define(
  'bot.switchAgent',
  (input: { botId: string; agentId: string }) => `bot:${input.botId}:agent:${input.agentId}`,
  input => updatePaBot(input.botId, { agentId: input.agentId }),
);

export const runUpdateBotLook = define(
  'bot.updateLook',
  (input: { botId: string; icon: string; color: string }) => `bot:${input.botId}:look:${input.icon}:${input.color}`,
  input => updatePaBot(input.botId, { icon: input.icon, color: input.color }),
);

export const runUpdateBotWorkspace = define(
  'bot.updateWorkspace',
  (input: { botId: string; workspaceId: string | null }) => `bot:${input.botId}:workspace:${input.workspaceId ?? 'home'}`,
  input => updatePaBot(input.botId, { workspaceId: input.workspaceId }),
);

/** One bot's own choice (v0.8.6), or `mode: null` to follow the setting for all. What is left out stays as it is; an empty model or effort takes it back. */
export const runSetBotFirstReply = define(
  'bot.firstReply',
  ({ botId, ...front }: { botId: string; mode?: 'off' | 'ack' | null; model?: string; effort?: string; agentId?: string }) => `bot:${botId}:first-reply:${fingerprint(JSON.stringify(front))}`,
  ({ botId, ...front }) => setPaBotFirstReply(botId, front),
);

export const runSetFirstReplies = define(
  'bot.firstReplies',
  (input: { mode: 'off' | 'ack' }) => `bots:first-replies:${input.mode}`,
  input => savePaQuickReplies(input.mode),
);

export const runPauseBot = define(
  'bot.pause',
  (input: { botId: string; paused: boolean }) => `bot:${input.botId}:pause:${input.paused}`,
  input => pausePaBot(input.botId, input.paused),
);

export const runDeleteBot = define(
  'bot.delete',
  (input: { botId: string; withSlackApp?: boolean }) => `bot:${input.botId}`,
  input => deletePaBot(input.botId, input.withSlackApp),
);

// A reaction to a message of a bot's DM: a soft signal.
export const runSetBotReaction = define(
  'bot.channel.react',
  (input: { botId: string; entryId: string; emoji: string; on: boolean }) =>
    `bot-reaction:${input.botId}:${input.entryId}:${input.emoji}:${input.on ? 1 : 0}`,
  input => setPaBotReaction(input.botId, input.entryId, input.emoji, input.on),
);

/** The token of a new connector comes back in a `Once`: see once.ts. */
export const runCreateBotConnector = define(
  'bot.createConnector',
  (input: { botId: string; name: string; wake: boolean; description?: string; icon?: string; ttl_seconds?: number; max_events?: number }) => `bot:${input.botId}:connector:${fingerprint(input.name)}`,
  async ({ botId, ...input }) => {
    const { binding, token, send_command, curl_command } = await createPaBotConnector(botId, input);
    return { binding: { ...binding, send_command, curl_command }, token: once(token) };
  },
);

export const runUpdateBotConnector = define(
  'bot.updateConnector',
  (input: { botId: string; bindingId: string; change: { name?: string; description?: string; icon?: string; wake?: boolean } }) =>
    `bot-connector:${input.botId}:${input.bindingId}:edit:${fingerprint(JSON.stringify(input.change))}`,
  input => updatePaBotConnector(input.botId, input.bindingId, input.change),
);

export const runRotateBotConnector = define(
  'bot.rotateConnector',
  (input: { botId: string; bindingId: string }) => `bot-connector:${input.botId}:${input.bindingId}:rotate`,
  async input => {
    const { binding, token, send_command, curl_command } = await rotatePaBotConnector(input.botId, input.bindingId);
    return { binding: { ...binding, send_command, curl_command }, token: once(token) };
  },
);

export const runRevokeBotConnector = define(
  'bot.revokeConnector',
  (input: { botId: string; bindingId: string }) => `bot-connector:${input.botId}:${input.bindingId}`,
  input => revokePaBotConnector(input.botId, input.bindingId),
);

export const runSaveBotMemoryFile = define(
  'bot.saveMemoryFile',
  (input: { botId: string; path: string; content: string }) =>
    `bot-memory:${input.botId}:${input.path}:${fingerprint(input.content)}`,
  input => savePaBotMemoryFile(input.botId, input.path, input.content),
);

export const runCancelPaJob = define(
  'bot.cancelJob',
  // One that never stops a Worker does not stand in for one that does.
  (input: { jobId: string; onlyIfOld?: boolean }) => `bot-job:${input.jobId}${input.onlyIfOld ? ':old' : ''}`,
  input => cancelPaJobRequest(input.jobId, input.onlyIfOld),
);
