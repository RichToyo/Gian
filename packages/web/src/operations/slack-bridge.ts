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
 * Entity keys (slack-bridge.md §10): `slack-bridge:config` (settings, the
 * workspace app's tokens), `slack-bridge:bot:{botId}` (connect,
 * replace, test and disconnect of one bot, and its Slack app's create and
 * update), `slack-bridge:primary` (the workspace app's test, check and update),
 * `slack-bridge:channel:{gianConvId}` (Stop relaying). 0.8.3 adds
 * `slack-bridge:sync` (Sync now), `slack-bridge:app-tokens` (the app
 * management pair) and `slack-bridge:app:{appId}` (Delete Slack app).
 */
import {
  auditSlackBridgeApp,
  clearSlackConfigToken,
  createSlackBridgeApp,
  deleteSlackBridgeApp,
  deleteSlackBridgeBot,
  deleteSlackBridgeChannel,
  finishSlackBridgeBot,
  rotateSlackConfigToken,
  saveSlackBridgeAppTokens,
  saveSlackConfigToken,
  syncSlackBridge,
  updateSlackBridgeApp,
  testSlackBridgeBot,
  testSlackBridgePrimary,
  updateSlackBridgeConfig,
  upsertSlackBridgeBot,
  type SlackBridgeAppResult,
  type SlackBridgeAppTokens,
  type SlackBridgeBotTestBody,
  type SlackBridgeBotUpsert,
  type SlackBridgeBotUpsertResult,
  type SlackBridgeConfigPatch,
  type SlackBridgePrimaryTestBody,
  type SlackBridgePrimaryTestResult,
  type SlackBridgeStatus,
  type SlackBridgeVerification,
  type SlackAppCheck,
  type SlackAppDiff,
  type SlackBotReport,
  type SlackConfigTokenStatus,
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
  'slackBridge.sync': 'pending',
  'slackBridge.saveAppTokens': 'pending',
  'slackBridge.createApp': 'pending',
  'slackBridge.updateApp': 'pending',
  'slackBridge.deleteApp': 'pending',
  'slackBridge.renewAppTokens': 'pending',
  'slackBridge.checkApp': 'pending',
  'slackBridge.finishBot': 'pending',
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
export const SLACK_BRIDGE_SYNC_KEY = 'slack-bridge:sync';
export const SLACK_BRIDGE_APP_TOKENS_KEY = 'slack-bridge:app-tokens';
export const slackBridgeAppKey = (appId: string) => `slack-bridge:app:${appId}`;

/** The overall switch (applies at once). */
export function setSlackBridgeEnabled(dispatch: SlackBridgeDispatch | null | undefined, enabled: boolean): Promise<SlackBridgeStatus> {
  return perform(dispatch, 'slackBridge.setEnabled', SLACK_BRIDGE_CONFIG_KEY, () => updateSlackBridgeConfig({ enabled }),
    [{ field: 'enabled', value: enabled }]);
}

/** The save bar (reactions and, only when channels were added, the full
 *  channel map), the member ID and automatic channels. Never a token. */
export function saveSlackBridgeConfig(dispatch: SlackBridgeDispatch | null | undefined,
  patch: Omit<SlackBridgeConfigPatch, 'enabled' | 'primaryBotToken' | 'primaryAppToken' | 'userToken'>): Promise<SlackBridgeStatus> {
  return perform(dispatch, 'slackBridge.saveConfig', SLACK_BRIDGE_CONFIG_KEY, () => updateSlackBridgeConfig(patch));
}

/** The tokens of the workspace's app: only the ones that are given (`""`
 *  removes one). They apply at once. */
export function saveSlackBridgeSharedTokens(dispatch: SlackBridgeDispatch | null | undefined,
  tokens: Pick<SlackBridgeConfigPatch, 'primaryBotToken' | 'primaryAppToken' | 'userToken'>): Promise<SlackBridgeStatus> {
  return perform(dispatch, 'slackBridge.saveSharedTokens', SLACK_BRIDGE_CONFIG_KEY,
    () => updateSlackBridgeConfig({ primaryBotToken: tokens.primaryBotToken, primaryAppToken: tokens.primaryAppToken, userToken: tokens.userToken }));
}

/** 0.8.3: Sync now (`POST /sync`, 202; 409 when the bridge is stopped). */
export function requestSlackBridgeSync(dispatch: SlackBridgeDispatch | null | undefined): Promise<{ queued: boolean }> {
  return perform(dispatch, 'slackBridge.sync', SLACK_BRIDGE_SYNC_KEY, () => syncSlackBridge());
}

/** 0.8.3: the app management token pair (both values; two `""` clear it). */
export function saveSlackBridgeManagementTokens(dispatch: SlackBridgeDispatch | null | undefined,
  tokens: SlackBridgeAppTokens): Promise<SlackBridgeStatus> {
  return perform(dispatch, 'slackBridge.saveAppTokens', SLACK_BRIDGE_APP_TOKENS_KEY, () => saveSlackBridgeAppTokens(tokens));
}

/** v0.8.5: the pair on a Host with onboarding; null removes it. */
export function saveSlackBridgeConfigToken(dispatch: SlackBridgeDispatch | null | undefined, tokens: SlackBridgeAppTokens | null): Promise<SlackConfigTokenStatus> {
  return perform(dispatch, 'slackBridge.saveAppTokens', SLACK_BRIDGE_APP_TOKENS_KEY, () => (tokens ? saveSlackConfigToken(tokens) : clearSlackConfigToken()));
}

export function renewSlackBridgeConfigToken(dispatch: SlackBridgeDispatch | null | undefined): Promise<SlackConfigTokenStatus> {
  return perform(dispatch, 'slackBridge.renewAppTokens', SLACK_BRIDGE_APP_TOKENS_KEY, () => rotateSlackConfigToken());
}

/** v0.8.5: what the app in Slack lacks. */
export function checkSlackBridgeBotApp(dispatch: SlackBridgeDispatch | null | undefined, botId: string, appId: string): Promise<SlackAppDiff> {
  return perform(dispatch, 'slackBridge.checkApp', slackBridgeBotKey(botId), async () => (await auditSlackBridgeApp(botId, appId)).diff);
}

/** v0.8.6: the same for the app of the whole workspace. Its key is its own,
 *  so a check never waits for a bot's. */
export function checkSlackBridgePrimaryApp(dispatch: SlackBridgeDispatch | null | undefined, appId: string): Promise<SlackAppCheck> {
  return perform(dispatch, 'slackBridge.checkApp', SLACK_BRIDGE_PRIMARY_KEY, () => auditSlackBridgeApp('primary', appId));
}
export function updateSlackBridgePrimaryApp(dispatch: SlackBridgeDispatch | null | undefined, appId: string): Promise<SlackBridgeAppResult> {
  return perform(dispatch, 'slackBridge.updateApp', SLACK_BRIDGE_PRIMARY_KEY, () => updateSlackBridgeApp('primary', appId));
}

/** v0.8.5: whether a bot with saved tokens is this app's and really connected. */
export function finishSlackBridgeBotSetup(dispatch: SlackBridgeDispatch | null | undefined, botId: string, appId: string, enable: boolean): Promise<SlackBotReport> {
  return perform(dispatch, 'slackBridge.finishBot', slackBridgeBotKey(botId), () => finishSlackBridgeBot(botId, appId, enable));
}

/** 0.8.3: Create Slack app for a local bot (not installed, bound or started). */
export function createSlackBridgeBotApp(dispatch: SlackBridgeDispatch | null | undefined, botId: string): Promise<SlackBridgeAppResult> {
  return perform(dispatch, 'slackBridge.createApp', slackBridgeBotKey(botId), () => createSlackBridgeApp(botId));
}

/** 0.8.3: Update app (replaces the manifest in Slack). */
export function updateSlackBridgeBotApp(dispatch: SlackBridgeDispatch | null | undefined, botId: string, appId: string): Promise<SlackBridgeAppResult> {
  return perform(dispatch, 'slackBridge.updateApp', slackBridgeBotKey(botId), () => updateSlackBridgeApp(botId, appId));
}

/** 0.8.3: Delete Slack app. `typedAppId` is the owner's typed confirmation;
 *  the Host refuses unless it equals `appId`. Never a local disconnect. */
export function deleteSlackBridgeBotApp(dispatch: SlackBridgeDispatch | null | undefined, appId: string, typedAppId: string): Promise<SlackBridgeAppResult> {
  return perform(dispatch, 'slackBridge.deleteApp', slackBridgeAppKey(appId), () => deleteSlackBridgeApp(appId, typedAppId));
}

/** Connect, Replace tokens and the direct message's Try again (`{ verify: true }`). */
export function bindSlackBridgeBot(dispatch: SlackBridgeDispatch | null | undefined, botId: string,
  upsert: SlackBridgeBotUpsert): Promise<SlackBridgeBotUpsertResult> {
  return perform(dispatch, 'slackBridge.bindBot', slackBridgeBotKey(botId), () => upsertSlackBridgeBot(botId, upsert));
}

/** `withApp` (0.8.6): its app in Slack goes, too. */
export function unbindSlackBridgeBot(dispatch: SlackBridgeDispatch | null | undefined, botId: string, withApp = false): Promise<{ ok: boolean }> {
  return perform(dispatch, 'slackBridge.unbindBot', slackBridgeBotKey(botId), () => deleteSlackBridgeBot(botId, withApp));
}

/** Test with the saved tokens (an empty body). */
export function testSlackBridgeBotConnection(dispatch: SlackBridgeDispatch | null | undefined, botId: string,
  body: SlackBridgeBotTestBody = {}): Promise<SlackBridgeVerification> {
  return perform(dispatch, 'slackBridge.testBot', slackBridgeBotKey(botId), () => testSlackBridgeBot(botId, body));
}

/** The workspace app's Test (empty body) and Check with Slack (typed tokens). */
export function testSlackBridgeShared(dispatch: SlackBridgeDispatch | null | undefined,
  body: SlackBridgePrimaryTestBody = {}): Promise<SlackBridgePrimaryTestResult> {
  return perform(dispatch, 'slackBridge.testShared', SLACK_BRIDGE_PRIMARY_KEY, () => testSlackBridgePrimary(body));
}

/** Stop relaying one local channel (never a DM mapping). */
export function unmapSlackBridgeChannel(dispatch: SlackBridgeDispatch | null | undefined, gianConvId: string): Promise<{ ok: boolean }> {
  return perform(dispatch, 'slackBridge.unmapChannel', slackBridgeChannelKey(gianConvId), () => deleteSlackBridgeChannel(gianConvId));
}
