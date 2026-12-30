/**
 * UI Operation Layer: the 0.7.7 channel writes (@gian/shared `groupRoutes`)
 * and channel uploads. Each is a registered `pending` operation on the app's
 * dispatcher (operations/bots.ts `define`); the group bindings
 * (bots/groups/) await their plain results. The Host validates every body
 * with `groupOperationSchemas` and answers with `groupOperationResults`.
 *
 * Entity keys name the write itself. Writes that carry a client key are
 * keyed by it, so a retry joins the run in flight and a later retry reaches
 * the Host with the same key.
 *
 * The reads the bindings need (hints for the rows on screen, the global
 * settings, a device's visibility) live here too: they are the group
 * routes' only callers and no view calls `fetch`.
 */
import {
  groupOperationResults, groupOperationSchemas, groupRoutes, remoteBotLinkRequestSchema, remoteBotLinkResultSchema,
  remoteBotsListResultSchema, botExternalChannelSettingSchema, type groupOperationSchemas as Schemas, type RemoteBotSummary,
} from '@gian/shared';
import { define } from './bots.js';
import { hostFetch, ImRequestError, imRequest } from '../api.js';
import type { ImMember } from '../conversations/im-types.js';
import { relabelRetiredCompanyIm } from '../conversations/remote-origin.js';

type Op = keyof typeof groupRoutes;
type Input<K extends Op> = ReturnType<(typeof Schemas)[K]['parse']>;
type Result<K extends Op> = ReturnType<(typeof groupOperationResults)[K]['parse']>;

/** The route of `op` with its path parameters filled from `input`. */
function route<K extends Op>(op: K, input: Record<string, unknown>): { method: string; path: string } {
  const [method, template] = groupRoutes[op].split(' ') as [string, string];
  const path = template.replace(/:([A-Za-z]+)/g, (_, key: string) => encodeURIComponent(String(input[key] ?? '')));
  return { method, path };
}

async function call<K extends Op>(op: K, input: Input<K>, signal?: AbortSignal): Promise<Result<K>> {
  const body = groupOperationSchemas[op].parse(input) as Record<string, unknown>;
  const { method, path } = route(op, body);
  const response = await hostFetch(path, {
    method,
    credentials: 'same-origin',
    cache: 'no-store',
    ...(signal ? { signal } : {}),
    ...(method === 'GET' ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  const data = await response.json().catch(() => null) as { error?: string } | null;
  if (!response.ok) throw new ImRequestError(response.status, data?.error || `Request failed (${response.status})`);
  return groupOperationResults[op].parse(data) as Result<K>;
}

// Reads (no operation: nothing changes on the Host).
export const readGroupHints = (input: Input<'readHints'>, signal?: AbortSignal) => call('readHints', input, signal);
export const readGroupSettings = (signal?: AbortSignal) => call('readSettings', {}, signal);
export const readGroupVisibility = (input: Input<'readVisibility'>, signal?: AbortSignal) => call('readVisibility', input, signal);

export const runCreateGroup = define(
  'group.create',
  (input: Input<'create'>) => `group-create:${input.clientKey}`,
  input => call('create', input),
);

/** The error of a membership write that only the channel's owner or an admin may make. */
export const MEMBERS_FORBIDDEN = 'members-forbidden';
const membership = <T>(write: Promise<T>): Promise<T> => write.catch((error: unknown) => {
  throw error instanceof ImRequestError && error.status === 403 ? new Error(MEMBERS_FORBIDDEN) : error;
});

/** Adds or removes a bot. This route and not the one for people: it first gives
 *  a bot of this Gian the member ID that a channel needs. */
export const runSetGroupMembership = define(
  'group.membership',
  (input: Input<'membership'>) => `group-membership:${input.channelId}:${input.botId}:${input.clientKey}`,
  input => membership(call('membership', input)),
);

/** Somebody else with an account, from the Host's directory of members. */
export interface DirectoryPerson {
  id: string;
  name: string;
  environmentName: string | null;
  /** A bot of Slack's; every other bot comes from the bots here and of paired Gians. */
  bot?: true;
}

/** Whom the Host knows from Slack. Its own list says so nowhere else. */
export const isSlackMember = (id: string): boolean => id.startsWith('slack_');

/** The people a channel can take (`GET /api/im/members`), without the owner.
 *  With `slack` (0.8.6) also the people and bots of the Slack workspace; a Host
 *  that doesn't know them leaves them out. */
export async function readDirectoryPeople(signal?: AbortSignal, slack = false): Promise<DirectoryPerson[]> {
  const { members = [] } = relabelRetiredCompanyIm(await imRequest<{ members?: ImMember[] }>(slack ? 'members?include_slack=true' : 'members', 'GET', undefined, signal));
  return members.filter(member => (member.kind === 'human' || isSlackMember(member.id)) && member.status === 'active' && !member.is_local)
    .map(member => ({
      id: member.id, name: member.display_name || member.handle, environmentName: isSlackMember(member.id) ? 'Slack' : member.host_label,
      ...(member.kind === 'bot' ? { bot: true as const } : {}),
    }));
}

const membersOf = (channelId: string) => `conversations/${encodeURIComponent(channelId)}/members`;

/** `memberId` only from the directory: the Host takes an unknown one as somebody new. */
export const runAddPerson = define(
  'group.addPerson',
  (input: { channelId: string; memberId: string }) => `group-person:${input.channelId}:${input.memberId}`,
  input => membership(imRequest(membersOf(input.channelId), 'POST', { member_ids: [input.memberId] })),
);

export const runRemovePerson = define(
  'group.removePerson',
  (input: { channelId: string; memberId: string }) => `group-person:${input.channelId}:${input.memberId}`,
  input => membership(imRequest(`${membersOf(input.channelId)}/${encodeURIComponent(input.memberId)}`, 'DELETE')),
);

// ── A channel itself (0.8.6) ───────────────────────────────────────────────
//
// Gian's own store of conversations, which older Hosts have too. One with a
// Slack Bridge that manages channels brings each change to a private channel
// there after its answer; `slackWarning` is only what it knows by then.

const channelPath = (channelId: string) => `conversations/${encodeURIComponent(channelId)}`;

/** Why a change of a channel was refused, for the words the page has for it. */
export const CHANNEL_FORBIDDEN = 'channel-forbidden';
export const CHANNEL_GONE = 'channel-gone';
const ofChannel = <T>(write: Promise<T>): Promise<T> => write.catch((error: unknown) => {
  if (!(error instanceof ImRequestError)) throw error;
  throw error.status === 403 ? new Error(CHANNEL_FORBIDDEN) : error.status === 404 ? new Error(CHANNEL_GONE) : error;
});

/** What the change did in Slack, as far as the Host can say at once. */
export interface SlackOutcome { slackWarning?: string }

/** A channel as Gian's store has it. */
export interface ChannelRecord { id: string; name: string | null; topic: string | null; archived_at?: string | null }

export interface ChannelChange { name?: string; topic?: string; archived?: boolean }

export const runUpdateChannel = define(
  'group.update',
  (input: { channelId: string; change: ChannelChange }) => `group-update:${input.channelId}:${JSON.stringify(input.change)}`,
  input => ofChannel(imRequest<{ conversation: ChannelRecord }>(channelPath(input.channelId), 'PATCH', input.change)),
);

export const runArchiveChannel = define(
  'group.archive',
  (input: { channelId: string }) => `group-archive:${input.channelId}`,
  input => ofChannel(imRequest<{ ok?: boolean }>(`${channelPath(input.channelId)}/archive`, 'POST', {})),
);

/** For good. `archiveSlack` archives its private channel in Slack as well;
 *  without it nothing changes there. */
export const runDeleteChannel = define(
  'group.delete',
  (input: { channelId: string; archiveSlack: boolean }) => `group-delete:${input.channelId}`,
  input => ofChannel(imRequest<SlackOutcome & { slackArchived?: boolean }>(`${channelPath(input.channelId)}${input.archiveSlack ? '?archive_slack=true' : ''}`, 'DELETE')),
);

export const runLeaveChannel = define(
  'group.leave',
  (input: { channelId: string; memberId: string }) => `group-leave:${input.channelId}`,
  input => ofChannel(imRequest<SlackOutcome>(`${membersOf(input.channelId)}/${encodeURIComponent(input.memberId)}`, 'DELETE')),
);

export const runJoinChannel = define(
  'group.join',
  (input: { channelId: string }) => `group-join:${input.channelId}`,
  input => ofChannel(imRequest<SlackOutcome & { conversation?: ChannelRecord }>(`${channelPath(input.channelId)}/join`, 'POST', {})),
);

/** Whoever is in the channel already is asked into it again: the Host invites
 *  in Slack whom it couldn't invite before. */
export const runInviteAgain = define(
  'group.inviteAgain',
  (input: { channelId: string; memberIds: readonly string[] }) => `group-invite:${input.channelId}`,
  input => membership(imRequest(membersOf(input.channelId), 'POST', { member_ids: input.memberIds })),
);

/** One channel, archived or not. */
export async function readChannel(channelId: string, signal?: AbortSignal): Promise<{ conversation: ChannelRecord; members: ImMember[] }> {
  const { conversation, members = [] } = await imRequest<{ conversation: ChannelRecord; members?: ImMember[] }>(channelPath(channelId), 'GET', undefined, signal);
  return { conversation, members };
}

/** The archived channels, the last archived first. `more`: there are more
 *  channels than the Host lists at once, so some may be missing. */
export async function readArchivedChannels(signal?: AbortSignal): Promise<{ channels: ChannelRecord[]; more: boolean }> {
  const { conversations = [], has_more: more = false } = await imRequest<{ conversations?: Array<{ conversation: ChannelRecord }>; has_more?: boolean }>(
    'conversations?kind=channel&limit=100', 'GET', undefined, signal);
  return {
    channels: conversations.map(row => row.conversation).filter(one => !!one.archived_at).sort((a, b) => String(b.archived_at).localeCompare(String(a.archived_at))),
    more,
  };
}

export const runSetGroupVisibility = define(
  'group.visibility',
  (input: Input<'visibility'>) => `group-visibility:${input.channelId}:${input.deviceId}:${input.clientKey}`,
  input => call('visibility', input),
);

export const runSelectGroupHint = define(
  'group.selectHint',
  (input: Input<'selectHint'>) => `group-hint-select:${input.channelId}:${input.messageId}:${input.clientKey}`,
  input => call('selectHint', input),
);

export const runDismissGroupHint = define(
  'group.dismissHint',
  (input: Input<'dismissHint'>) => `group-hint-dismiss:${input.channelId}:${input.epoch}:${input.rootId ?? ''}`,
  input => call('dismissHint', input),
);

export const runUpdateGroupSettings = define(
  'group.updateSettings',
  (input: Input<'updateSettings'>) => `group-settings:${input.clientKey}`,
  input => call('updateSettings', input),
);

export const runResolveGroupTask = define(
  'group.resolveTask',
  (input: Input<'resolveTask'>) => `group-task:${input.taskId}:${input.clientKey}`,
  input => call('resolveTask', input),
);

export const runRetryGroupDispatch = define(
  'group.retryDispatch',
  (input: Input<'retryDispatch'>) => `group-retry:${input.channelId}:${input.dispatchId}:${input.clientKey}`,
  input => call('retryDispatch', input),
);

/** A channel upload's stored file: forwarded by its Host path like a session upload. */
export interface ChannelUpload { path: string; name: string; size: number; mime: string }

/** Stores a clipboard image (no path on disk) in the channel's Host
 *  attachment store (`POST /api/pa/channels/:channelId/attachments`). Files
 *  and pictures on disk never come here: they go by path. */
export const runUploadChannelAttachment = define(
  'conversation.upload',
  (input: { channelId: string; key: string; blob: Blob; filename: string }) => `conversation-upload:${input.channelId}:${input.key}`,
  async input => {
    const form = new FormData();
    form.append('file', input.blob, input.filename);
    const response = await hostFetch(`/api/pa/channels/${encodeURIComponent(input.channelId)}/attachments`, {
      method: 'POST', credentials: 'same-origin', body: form,
    });
    const data = await response.json().catch(() => null) as (ChannelUpload & { error?: string }) | null;
    if (!response.ok || !data || typeof data.path !== 'string') throw new Error(data?.error || `Upload failed (${response.status})`);
    return { path: data.path, name: data.name, size: data.size, mime: data.mime } satisfies ChannelUpload;
  },
);

// ── Remote bots (0.7.7 Remote) ─────────────────────────────────────────────

/** Bots on the owner's other Gians (`GET /api/pa/remote-bots`): the ones
 *  that opted in (`allowExternalChannels`) may join a channel here. */
export async function readRemoteBots(signal?: AbortSignal): Promise<RemoteBotSummary[]> {
  const response = await hostFetch('/api/pa/remote-bots', { credentials: 'same-origin', cache: 'no-store', ...(signal ? { signal } : {}) });
  if (!response.ok) throw new Error(`Remote bots unavailable (${response.status})`);
  return remoteBotsListResultSchema.parse(relabelRetiredCompanyIm(await response.json())).items;
}

/** Links an opted-in remote bot as a member here (its `memberId` is the
 *  ID a channel's membership takes). */
export const runLinkRemoteBot = define(
  'group.linkRemoteBot',
  (input: { environmentId: string; remoteBotId: string }) => `remote-bot-link:${input.environmentId}:${input.remoteBotId}`,
  async input => {
    const body = remoteBotLinkRequestSchema.parse(input);
    const response = await hostFetch('/api/pa/remote-bots/link', {
      method: 'POST', credentials: 'same-origin', cache: 'no-store',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const data = await response.json().catch(() => null) as { error?: string } | null;
    if (!response.ok) throw new Error(data?.error || `Link failed (${response.status})`);
    return remoteBotLinkResultSchema.parse(data);
  },
);

// ── Paired devices (Remote settings) ───────────────────────────────────────

/** A paired device as the channel controls need it. */
export interface PairedDevice {
  id: string; name: string; platform: string;
  /** `allow_channel_controller`: another of the owner's Gians may run channel members here. */
  allowChannelController: boolean;
  /** Only a Host controller may get it (never a phone or browser). */
  isHostController: boolean;
}

/** This Host's paired devices, not revoked (`GET /api/remote/settings`). */
export async function readPairedDevices(signal?: AbortSignal): Promise<PairedDevice[]> {
  const response = await hostFetch('/api/remote/settings', { credentials: 'same-origin', cache: 'no-store', ...(signal ? { signal } : {}) });
  if (!response.ok) throw new Error(`Remote settings unavailable (${response.status})`);
  const data = await response.json() as { devices?: Array<{ id?: unknown; name?: unknown; platform?: unknown; revoke_status?: unknown;
    allow_channel_controller?: unknown; is_host_controller?: unknown }> };
  return (Array.isArray(data.devices) ? data.devices : [])
    .filter(device => typeof device.id === 'string' && device.revoke_status !== 'revoked')
    .map(device => ({
      id: device.id as string,
      name: typeof device.name === 'string' ? device.name : (device.id as string),
      platform: typeof device.platform === 'string' ? device.platform : '',
      allowChannelController: device.allow_channel_controller === true,
      isHostController: device.is_host_controller === true,
    }));
}

// ── A bot's opt-in to other Gians' channels ────────────────────────────────

/** "Allow in other Gians' channels" (`pa_bots.allow_external_channels`,
 *  default off): `PUT /api/pa/bots/:botId/external-channels` with
 *  `botExternalChannelSettingSchema`. */
export const runSetBotExternalChannels = define(
  'group.botExternalChannels',
  (input: { botId: string; allowExternalChannels: boolean }) => `bot-external-channels:${input.botId}`,
  async input => {
    const body = botExternalChannelSettingSchema.parse({ allowExternalChannels: input.allowExternalChannels });
    const response = await hostFetch(`/api/pa/bots/${encodeURIComponent(input.botId)}/external-channels`, {
      method: 'PUT', credentials: 'same-origin', cache: 'no-store',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const data = await response.json().catch(() => null) as { error?: string } | null;
    if (!response.ok) throw new Error(data?.error || `Update failed (${response.status})`);
    return botExternalChannelSettingSchema.parse(data);
  },
);

// ── A bot's DM visibility policy (private vs public) ───────────────────────

export type BotDmVisibility = 'private' | 'public';

export interface BotDmPolicy {
  botMemberId: string;
  visibility: BotDmVisibility;
  allowedMachineIds: string[];
  hostMachineId?: string;
}

function parseBotDmPolicy(raw: unknown): BotDmPolicy | null {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
  const policy = obj?.policy && typeof obj.policy === 'object' ? (obj.policy as Record<string, unknown>) : obj;
  if (!policy) return null;
  const vis = policy.dm_visibility === 'public' ? 'public' : policy.dm_visibility === 'private' ? 'private' : null;
  if (!vis) return null;
  return {
    botMemberId: typeof policy.bot_member_id === 'string' ? policy.bot_member_id : '',
    visibility: vis,
    allowedMachineIds: Array.isArray(policy.allowed_machine_ids)
      ? policy.allowed_machine_ids.filter((item): item is string => typeof item === 'string')
      : [],
    ...(typeof policy.host_machine_id === 'string' && policy.host_machine_id ? { hostMachineId: policy.host_machine_id } : {}),
  };
}

/** Reads a bot's persisted DM visibility policy (`GET /api/im/bots/:id/dm-policy`). */
export async function readBotDmPolicy(botId: string, signal?: AbortSignal): Promise<BotDmPolicy | null> {
  const response = await hostFetch(`/api/im/bots/${encodeURIComponent(botId)}/dm-policy`, {
    credentials: 'same-origin',
    cache: 'no-store',
    ...(signal ? { signal } : {}),
  });
  if (!response.ok) return null;
  return parseBotDmPolicy(await response.json().catch(() => null));
}

/** Updates a bot's persisted DM visibility policy (`PUT /api/im/bots/:id/dm-policy`). */
export const runSetBotDmPolicy = define(
  'group.botDmPolicy',
  (input: { botId: string; visibility: BotDmVisibility; allowedMachineIds?: string[]; hostMachineId?: string }) =>
    `bot-dm-policy:${input.botId}`,
  async input => {
    const response = await hostFetch(`/api/im/bots/${encodeURIComponent(input.botId)}/dm-policy`, {
      method: 'PUT',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        dm_visibility: input.visibility,
        allowed_machine_ids: input.allowedMachineIds ?? [],
        ...(input.hostMachineId ? { host_machine_id: input.hostMachineId } : {}),
      }),
    });
    const data = await response.json().catch(() => null) as { error?: string } | null;
    if (!response.ok) throw new Error(data?.error || `Update failed (${response.status})`);
    const parsed = parseBotDmPolicy(data);
    if (!parsed) throw new Error('Invalid DM policy response');
    return parsed;
  },
);

// ── Reactions in a group channel ───────────────────────────────────────────

/** An owner reaction on a group channel message (PUT adds, DELETE removes;
 *  `reactionEmojiSchema`). The Host answers with the message's reactions and
 *  wakes no bot. A DM's reactions keep their bot route (`bot.channel.react`). */
export const runSetChannelReaction = define(
  'group.react',
  (input: { channelId: string; entryId: string; emoji: string; on: boolean }) =>
    `group-reaction:${input.channelId}:${input.entryId}:${input.emoji}:${input.on ? 1 : 0}`,
  async input => {
    const path = `/api/pa/channels/${encodeURIComponent(input.channelId)}/entries/${encodeURIComponent(input.entryId)}/reactions/${encodeURIComponent(input.emoji)}`;
    const response = await hostFetch(path, { method: input.on ? 'PUT' : 'DELETE', credentials: 'same-origin', cache: 'no-store' });
    const data = await response.json().catch(() => null) as { error?: string; reactions?: unknown } | null;
    if (!response.ok) throw new Error(data?.error || `Reaction failed (${response.status})`);
    return data;
  },
);
