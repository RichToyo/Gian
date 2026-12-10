import { CHANNELS_FEATURE } from './channels.js';
import { REMOTE_CHANNEL_MEMBER_FEATURE } from './remote-channel-member.js';
import { REMOTE_MAJOR_VERSION, REMOTE_MAX_MINOR_VERSION, REMOTE_MIN_MINOR_VERSION, REMOTE_PROTOCOL, WIRE_FEATURES } from './constants.js';
import { helloOkSchema, helloSchema, negotiateHello, type Hello, type HelloOk } from './control.js';
import { RemoteProtocolError } from './errors.js';
import { parseClosed } from './validation.js';

/** Features a client advertises only when it explicitly opts in. */
export interface RemoteHelloOptions {
  sessionDirectoryV1?: boolean;
  executionHintsV1?: boolean;
  executionDetailV1?: boolean;
  interactionDetailV1?: boolean;
  pushV1?: boolean;
  /** wire.bots_v1; offer it together with sessionDirectoryV1. */
  botsV1?: boolean;
  botChannelV1?: boolean;
  channelsV1?: boolean;
  botManagementV1?: boolean;
  /** wire.remote_channel_member_v1; offered ONLY by Gian Desktop Host controllers,
   *  never by phones or browsers, together with sessionDirectoryV1 and botsV1. */
  remoteChannelMemberV1?: boolean;
  /** wire.execution_activity_v1; desktop controllers offer it together with
   *  executionDetailV1. */
  executionActivityV1?: boolean;
}

export function createRemoteHello(deviceId: string, clientVersion: string, options?: RemoteHelloOptions): Hello {
  const capabilities = WIRE_FEATURES.filter(feature => (feature !== 'wire.session_directory_v1' || options?.sessionDirectoryV1 === true)
    && (feature !== 'wire.execution_hints_v1' || options?.executionHintsV1 === true)
    && (feature !== 'wire.execution_detail_v1' || options?.executionDetailV1 === true)
    && (feature !== 'wire.interaction_detail_v1' || options?.interactionDetailV1 === true)
    && (feature !== 'wire.push_v1' || options?.pushV1 === true)
    && (feature !== CHANNELS_FEATURE || (options?.channelsV1 === true && options.botsV1 === true && options.sessionDirectoryV1 === true))
    && (feature !== 'wire.bot_channel_v1' || (options?.botChannelV1 === true && options.botsV1 === true && options.sessionDirectoryV1 === true))
    && (feature !== REMOTE_CHANNEL_MEMBER_FEATURE || (options?.remoteChannelMemberV1 === true && options.botsV1 === true && options.sessionDirectoryV1 === true))
    && (feature !== 'wire.bot_management_v1' || options?.botManagementV1 === true)
    && (feature !== 'wire.bots_v1' || options?.botsV1 === true)
    && (feature !== 'wire.execution_activity_v1' || options?.executionActivityV1 === true));
  return helloSchema.parse({ type: 'hello', protocol: REMOTE_PROTOCOL, client_version: clientVersion, major_version: REMOTE_MAJOR_VERSION, min_minor_version: REMOTE_MIN_MINOR_VERSION, max_minor_version: REMOTE_MAX_MINOR_VERSION, capabilities, device_id: deviceId });
}
export function acceptRemoteHello(raw: unknown, identity: { deviceId: string; connectionId: string; hostGeneration: string; hostVersion: string; botChannelV1?: boolean; channelsV1?: boolean; remoteChannelMemberV1?: boolean }, now = Date.now()): HelloOk {
  const hello = parseClosed(helloSchema, raw);
  if (hello.device_id !== identity.deviceId) throw new RemoteProtocolError('INVALID_FRAME', 'hello device does not match the authenticated route');
  const selected = negotiateHello({ peer_min_minor: hello.min_minor_version, peer_max_minor: hello.max_minor_version, peer_capabilities: hello.capabilities, local_capabilities: WIRE_FEATURES.filter(feature => (feature !== 'wire.bot_channel_v1' || identity.botChannelV1 === true)
      && (feature !== CHANNELS_FEATURE || identity.channelsV1 === true)
      && (feature !== REMOTE_CHANNEL_MEMBER_FEATURE || identity.remoteChannelMemberV1 === true)) });
  return helloOkSchema.parse({ type: 'hello.ok', protocol: REMOTE_PROTOCOL, host_version: identity.hostVersion, host_generation: identity.hostGeneration, connection_id: identity.connectionId, negotiated_major_version: REMOTE_MAJOR_VERSION, ...selected, server_time: now });
}
export function validateRemoteHelloReply(raw: unknown, offer: Hello, connectionId: string, hostGeneration: string): HelloOk {
  const reply = parseClosed(helloOkSchema, raw);
  if (reply.connection_id !== connectionId || reply.host_generation !== hostGeneration
    || reply.negotiated_minor_version < offer.min_minor_version || reply.negotiated_minor_version > offer.max_minor_version
    || ((reply.negotiated_capabilities.includes('wire.bot_channel_v1')
        || reply.negotiated_capabilities.includes(CHANNELS_FEATURE)
        || reply.negotiated_capabilities.includes(REMOTE_CHANNEL_MEMBER_FEATURE)) &&
      !(reply.negotiated_capabilities.includes('wire.bots_v1') && reply.negotiated_capabilities.includes('wire.session_directory_v1')))
    || reply.negotiated_capabilities.some(feature => !offer.capabilities.includes(feature))) {
    throw new RemoteProtocolError('PROTOCOL_VERSION_UNSUPPORTED', 'hello reply differs from the offered protocol or authenticated connection');
  }
  return reply;
}
