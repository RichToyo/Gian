/**
 * UI Operation Layer: Slack Bridge writes (v0.8.2 WS-3d, slack-bridge.md
 * §10). Every `/api/slack-bridge` write is a registered operation.
 *
 * Inputs carry a closure, as the translation operations do: the dispatcher
 * and the operation store only ever see the entity key and the callbacks,
 * never the request body. A token typed in a dialog therefore never reaches
 * the run history. Each operation also settles with no result (the closure
 * hands the Host's answer straight to its caller), so masked values and
 * test results stay out of the store too.
 *
 * Entity keys (slack-bridge.md §10): `slack-bridge:config` (settings and the
 * shared app tokens), `slack-bridge:bot:{botId}` (connect, replace, test and
 * disconnect of one bot), `slack-bridge:primary` (the shared app test) and
 * `slack-bridge:channel:{gianConvId}` (Stop relaying).
 */
import {
  deleteSlackBridgeBot,
  deleteSlackBridgeChannel,
  testSlackBridgeBot,
  testSlackBridgePrimary,
  updateSlackBridgeConfig,
  upsertSlackBridgeBot,
  type SlackBridgeBotTestBody,
  type SlackBridgeBotUpsert,
  type SlackBridgeBotUpsertResult,
  type SlackBridgeConfigPatch,
  type SlackBridgePrimaryTestBody,
  type SlackBridgePrimaryTestResult,
  type SlackBridgeStatus,
  type SlackBridgeVerification,
} from '../api.js';
import { createOperationDispatcher, type OperationDispatcher } from './dispatcher.js';
import { registry } from './registry.js';
import type { FieldWrite, OperationDefinition, OperationName, OperationPolicy } from './types.js';

type SlackBridgeOperationName = Extract<OperationName, `slackBridge.${string}`>;

/** What the dispatcher sees: a key and callbacks, no request data. The
 *  switch also names its optimistic field (`enabled`, never a secret). */
interface SlackBridgeOperationInput {
  key: string;
  writes?: FieldWrite[];
  execute: () => Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
}

/** Verification and live connection checks can take a while; expiry means
 *  the outcome is unknown, never that it failed. */
const TIMEOUT_MS = 90_000;

function definition(policy: OperationPolicy): OperationDefinition<SlackBridgeOperationInput> {
  return {
    policy,
    entityKey: input => input.key,
    ...(policy === 'optimistic' ? { optimisticWrites: (input: SlackBridgeOperationInput) => input.writes ?? [] } : {}),
    timeoutMs: TIMEOUT_MS,
    execute: async input => {
      try { input.resolve(await input.execute()); }
      catch (error) { input.reject(error); throw error; }
    },
  };
}

const POLICIES: Record<SlackBridgeOperationName, OperationPolicy> = {
  'slackBridge.setEnabled': 'optimistic',
  'slackBridge.saveConfig': 'pending',
  'slackBridge.saveSharedTokens': 'pending',
  'slackBridge.bindBot': 'pending',
  'slackBridge.unbindBot': 'pending',
  'slackBridge.testBot': 'pending',
  'slackBridge.testShared': 'pending',
  'slackBridge.unmapChannel': 'pending',
};
for (const [name, policy] of Object.entries(POLICIES) as Array<[SlackBridgeOperationName, OperationPolicy]>) {
  registry.register(name, definition(policy));
}

export type SlackBridgeDispatch = OperationDispatcher['dispatch'];

let fallback: OperationDispatcher | null = null;

/** Runs one write through the app's dispatcher (or a local one outside the
 *  app shell, as in tests) and returns the Host's answer. */
function perform<T>(dispatch: SlackBridgeDispatch | null | undefined, name: SlackBridgeOperationName, key: string,
  execute: () => Promise<T>, writes?: FieldWrite[]): Promise<T> {
  const run = dispatch ?? (fallback ??= createOperationDispatcher()).dispatch;
  return new Promise<T>((resolve, reject) => {
    let started = false;
    const input: SlackBridgeOperationInput = {
      key,
      ...(writes ? { writes } : {}),
      execute: () => { started = true; return execute(); },
      resolve: value => resolve(value as T),
      reject,
    };
    try {
      const result = run(name, input);
      if (result.phase === 'failed') reject(new Error(result.error ?? 'The change could not be made.'));
      // The same write on the same entity is already in flight: the
      // dispatcher joined it, so this one never ran.
      else if (!started) reject(new Error('This change is already in progress.'));
    } catch (error) {
      reject(error);
    }
  });
}

export const SLACK_BRIDGE_CONFIG_KEY = 'slack-bridge:config';
export const SLACK_BRIDGE_PRIMARY_KEY = 'slack-bridge:primary';
export const slackBridgeBotKey = (botId: string) => `slack-bridge:bot:${botId}`;
export const slackBridgeChannelKey = (gianConvId: string) => `slack-bridge:channel:${gianConvId}`;

/** The overall switch (applies at once). */
export function setSlackBridgeEnabled(dispatch: SlackBridgeDispatch | null | undefined, enabled: boolean): Promise<SlackBridgeStatus> {
  return perform(dispatch, 'slackBridge.setEnabled', SLACK_BRIDGE_CONFIG_KEY, () => updateSlackBridgeConfig({ enabled }),
    [{ field: 'enabled', value: enabled }]);
}

/** The save bar: member ID, reactions, auto channels and the channel map. */
export function saveSlackBridgeConfig(dispatch: SlackBridgeDispatch | null | undefined,
  patch: Omit<SlackBridgeConfigPatch, 'enabled' | 'primaryBotToken' | 'primaryAppToken' | 'primaryUserToken'>): Promise<SlackBridgeStatus> {
  return perform(dispatch, 'slackBridge.saveConfig', SLACK_BRIDGE_CONFIG_KEY, () => updateSlackBridgeConfig(patch));
}

/** The shared app tokens (applies at once; `""` removes one). */
export function saveSlackBridgeSharedTokens(dispatch: SlackBridgeDispatch | null | undefined,
  tokens: Pick<SlackBridgeConfigPatch, 'primaryBotToken' | 'primaryAppToken' | 'primaryUserToken'>): Promise<SlackBridgeStatus> {
  return perform(dispatch, 'slackBridge.saveSharedTokens', SLACK_BRIDGE_CONFIG_KEY, () => updateSlackBridgeConfig(tokens));
}

/** Connect, Replace tokens and the direct message's Try again (`{ verify: true }`). */
export function bindSlackBridgeBot(dispatch: SlackBridgeDispatch | null | undefined, botId: string,
  upsert: SlackBridgeBotUpsert): Promise<SlackBridgeBotUpsertResult> {
  return perform(dispatch, 'slackBridge.bindBot', slackBridgeBotKey(botId), () => upsertSlackBridgeBot(botId, upsert));
}

export function unbindSlackBridgeBot(dispatch: SlackBridgeDispatch | null | undefined, botId: string): Promise<{ ok: boolean }> {
  return perform(dispatch, 'slackBridge.unbindBot', slackBridgeBotKey(botId), () => deleteSlackBridgeBot(botId));
}

/** Test with the saved tokens (an empty body). */
export function testSlackBridgeBotConnection(dispatch: SlackBridgeDispatch | null | undefined, botId: string,
  body: SlackBridgeBotTestBody = {}): Promise<SlackBridgeVerification> {
  return perform(dispatch, 'slackBridge.testBot', slackBridgeBotKey(botId), () => testSlackBridgeBot(botId, body));
}

/** The shared app's Test (empty body) and Check with Slack (typed tokens). */
export function testSlackBridgeShared(dispatch: SlackBridgeDispatch | null | undefined,
  body: SlackBridgePrimaryTestBody = {}): Promise<SlackBridgePrimaryTestResult> {
  return perform(dispatch, 'slackBridge.testShared', SLACK_BRIDGE_PRIMARY_KEY, () => testSlackBridgePrimary(body));
}

/** Stop relaying one local channel (never a DM mapping). */
export function unmapSlackBridgeChannel(dispatch: SlackBridgeDispatch | null | undefined, gianConvId: string): Promise<{ ok: boolean }> {
  return perform(dispatch, 'slackBridge.unmapChannel', slackBridgeChannelKey(gianConvId), () => deleteSlackBridgeChannel(gianConvId));
}
