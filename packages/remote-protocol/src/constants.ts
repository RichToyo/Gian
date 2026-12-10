export const AUTH_PROTOCOL = 'gian.remote.auth/1' as const;
export const RELAY_PROTOCOL = 'gian.relay/1' as const;
export const REMOTE_PROTOCOL = 'gian.remote/1' as const;

export const REMOTE_MAJOR_VERSION = 1 as const;
export const REMOTE_MIN_MINOR_VERSION = 1 as const;
export const REMOTE_MAX_MINOR_VERSION = 3 as const;

export const WIRE_FEATURES = [
  'wire.snapshot_parts',
  'wire.content_resume',
  'wire.transcript_page',
  'wire.execution_v1',
  /** Device-target execution authorization. Peers without this negotiated
   *  feature keep the legacy account-target behavior and fail closed. */
  'wire.device_execution_target',
  /** Snapshot `host.locale` (the Host UI locale) may be sent only when this
   *  feature was negotiated; older clients parse snapshots closed. */
  'wire.host_locale',
  /** Conversation translation: per-session auto-translate state, minimal
   *  display DTOs on transcript items/pages, translation.* commands and
   *  translation.updated events. Sent only when negotiated; older clients
   *  parse every frame closed. */
  'wire.conversation_translation',
  /** Explicitly opted-in conversation directory/access policy and taskless
   * creation. Not advertised by legacy/default client hello helpers. */
  'wire.session_directory_v1',
  /** Explicitly opted-in, content-free execution.changed hints for exported
   *  executions. Advertised only by desktop controllers, never by the
   *  legacy/default client hello helpers Remote Web uses. */
  'wire.execution_hints_v1',
  /** Explicitly opted-in, size-capped and redacted detail (command line,
   *  output tail, changed files, tool input, error message) beside
   *  execution.sync history items. Advertised only by desktop controllers,
   *  never by the legacy/default client hello helpers Remote Web uses. */
  'wire.execution_detail_v1',
  /** Explicitly opted-in interaction detail in execution.sync: inputs carry
   *  required/placeholder/description, actions carry `values_optional`
   *  (Cancel-like actions that need no input values) and an approve/reject
   *  `intent`, and history answers may hold booleans. Advertised only by
   *  desktop controllers, never by the legacy/default client hello helpers
   *  Remote Web uses; older peers parse every frame closed. */
  'wire.interaction_detail_v1',
  /** Explicitly opted-in push notifications: the client may send
   *  push.configure, and the Host sends end-to-end encrypted notices for it
   *  through the Remote Server while it isn't connected. Advertised only by
   *  clients that can receive pushes (the iOS app); older Hosts ignore it. */
  'wire.push_v1',
  /** Explicitly opted-in bots (docs/remote-bots.md): bots.list, bots.read,
   *  bots.answer, the live-only bots.changed hint and the `bot` field on user
   *  transcript items. Effective only together with
   *  wire.session_directory_v1; older peers parse every frame closed. */
  'wire.bots_v1',
  'wire.bot_channel_v1',
  'wire.channels_v1',
  'wire.bot_management_v1',
  /** Explicitly opted-in Host-controller-only capability allowing a remote Gian
   *  Host to pull opted-in bots into its local channels (`bots.channel.*` and
   *  `bots.channel.event`). Never advertised by phones or browsers. */
  'wire.remote_channel_member_v1',
  /** Explicitly opted-in turn activity in execution.sync, so a mirrored turn
   *  shows the lines the executing Host shows: the Agent's reasoning beside
   *  the history (`reasoning`, placed after a history sequence and taking
   *  none of its own) and a sub-agent's task and result as detail beside its
   *  item. Advertised only by desktop controllers, never by the
   *  legacy/default client hello helpers Remote Web uses; older peers parse
   *  every frame closed. */
  'wire.execution_activity_v1',
] as const;

export const REMOTE_METHODS = [
  'execution.create',
  'execution.list',
  'execution.sync',
  'catalog.read',
  'catalog.agent',
  'execution.configure',
  'state.refresh',
  'directory.list',
  'session.subscribe',
  'session.page',
  'command.status',
  'session.create',
  'session.update',
  'session.send',
  'session.stop',
  'queue.update',
  'queue.remove',
  'queue.clear',
  'queue.send_now',
  'interaction.respond',
  'translation.state',
  'translation.set_auto',
  'translation.request',
  'translation.cancel',
  'translation.result_text',
  'translation.request_status',
  'file.preview',
  'file.resolve',
  'file.tree',
  'file.list',
  'git.read',
  'proxy.logo',
  'push.configure',
  'bots.list',
  'bots.read',
  'bots.channel',
  'bots.thread',
  'channels.list',
  'channels.history',
  'channels.thread',
  'bots.answer',
  'bots.work',
  'bots.settings',
  'bots.create',
  'bots.update',
  'bots.pause',
  'bots.delete',
  'bots.memory.list',
  'bots.memory.read',
  'bots.memory.write',
  'bots.connectors.list',
  'bots.connectors.create',
  'bots.connectors.revoke',
  'bots.channel.dispatch',
  'bots.channel.sync',
  'bots.channel.cancel',
  'bots.channel.answer',
] as const;

/** Push notifications (wire.push_v1): the events a device can ask for. */
export const PUSH_EVENTS = ['completed', 'waiting', 'failed'] as const;
/** A device's AES-256-GCM notice key. */
export const PUSH_KEY_BYTES = 32;
/** base64url(nonce ‖ ciphertext ‖ tag) of one encrypted notice. */
export const MAX_PUSH_CIPHERTEXT_CHARS = 3000;
/** Notices per /api/v1/host/push request. */
export const MAX_PUSH_BATCH = 20;
/** The notice's visible text, before encryption. */
export const MAX_PUSH_TITLE_CHARS = 120;
export const MAX_PUSH_BODY_CHARS = 240;

export const BUSINESS_CAPABILITY_IDS = [
  'catalog.read',
  'state.refresh',
  'task.read',
  'session.read',
  'session.create',
  'session.update',
  'session.send',
  'session.stop',
  'queue.read',
  'queue.add',
  'queue.update',
  'queue.remove',
  'queue.clear',
  'queue.send_now',
  'turn.steer',
  'interaction.read',
  'interaction.respond',
  'attachment.upload',
  'attachment.read',
  'file.read',
  'file.download',
] as const;

export const REMOTE_ERROR_CODES = [
  'IDEMPOTENCY_CONFLICT',
  'AUTH_REQUIRED',
  'DEVICE_NOT_PAIRED',
  'DEVICE_REVOKED',
  'HOST_OFFLINE',
  'HOST_RESTARTED',
  'REMOTE_CAPABILITY_DENIED',
  'PROTOCOL_VERSION_UNSUPPORTED',
  'PRECONDITION_FAILED',
  'COMMAND_EXPIRED',
  'SNAPSHOT_REQUIRED',
  'INVALID_FRAME',
  'FRAME_TOO_LARGE',
  'RATE_LIMITED',
  'ATTACHMENT_NOT_FOUND',
  'ATTACHMENT_HASH_MISMATCH',
  'UPLOAD_EXPIRED',
  'TRANSFER_CONFLICT',
  'FILE_REFERENCE_EXPIRED',
  'FILE_TOO_LARGE',
  'RESOURCE_NOT_FOUND',
  'UNKNOWN_OUTCOME',
  'ENROLLMENT_CONSUMED',
  'ENROLLMENT_EXPIRED',
  'CONTROLLER_NOT_ADMITTED',
  'CONTROLLER_ALREADY_ADMITTED',
  'CONTROLLER_REVOKED',
  'MIGRATION_CHALLENGE_EXPIRED',
] as const;

export const TRANSPORT_DIRECTIONS = [
  'host_to_device',
  'device_to_host',
] as const;

export const FRAME_CLASSES = ['control', 'content'] as const;

export const CROCKFORD_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ' as const;

export const MAX_RELAY_FRAME_BYTES = 512 * 1024;
/** Room a relay frame needs beside its ciphertext (ids, sequences, times). */
export const RELAY_FRAME_ENVELOPE_RESERVE_BYTES = 2 * 1024;
/** Largest inner plaintext whose sealed frame still fits MAX_RELAY_FRAME_BYTES:
 *  AES-GCM adds a 16-byte tag and base64url grows the ciphertext by a third.
 *  Senders check it before sealing, because a sealed frame that is never sent
 *  leaves a transport sequence gap that closes the session. */
export const MAX_RELAY_PLAINTEXT_BYTES = Math.floor((MAX_RELAY_FRAME_BYTES - RELAY_FRAME_ENVELOPE_RESERVE_BYTES) * 3 / 4) - 16;
export const MAX_CONTENT_CHUNK_PLAINTEXT_BYTES = 256 * 1024;
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
export const MAX_FILE_PREVIEW_BYTES = 1 * 1024 * 1024;
export const CONTROL_OUTBOX_MAX_FRAMES = 2048;
export const CONTROL_OUTBOX_MAX_BYTES = 16 * 1024 * 1024;
export const MAX_DEVICES_PER_HOST = 20;
export const MAX_CONNECTIONS_PER_DEVICE = 2;
export const AUTH_RATE_LIMIT_PER_MINUTE = 10;
export const MAX_CONTROL_FRAMES_PER_SECOND = 100;
/** Host sender burst bucket. A 20-frame capacity with a 60 frames/s refill
 *  keeps every rolling Server second (100-frame hard limit) at ≤ 80 frames. */
export const RELAY_FRAME_BURST_CAPACITY = 20;
export const RELAY_FRAME_REFILL_PER_SECOND = 60;
/** Live assistant deltas sharing one transcript item merge within this window. */
export const TRANSCRIPT_COALESCE_MS = 50;
/** A Host sends at most one execution.changed hint per session per window. */
export const EXECUTION_HINT_COALESCE_MS = 250;
/** History-only changes (a streaming Turn's appends) hint at most once per
 *  this window, the cadence controllers polled an active Turn at before
 *  hints. A state, queue or interaction change pulls the trailing hint
 *  forward to EXECUTION_HINT_COALESCE_MS. */
export const EXECUTION_HINT_HISTORY_COALESCE_MS = 1000;
/** wire.execution_detail_v1 caps, in UTF-8 bytes of each text. A command
 *  line, error message or tool input summary keeps its head, output its tail. */
export const EXECUTION_DETAIL_TEXT_BYTES = 4 * 1024;
export const EXECUTION_DETAIL_INPUT_BYTES = 2 * 1024;
export const EXECUTION_DETAIL_OUTPUT_BYTES = 16 * 1024;
/** A diff is sent only whole and only up to this size, never cut. */
export const EXECUTION_DETAIL_DIFF_BYTES = 16 * 1024;
export const EXECUTION_DETAIL_MAX_FILES = 64;
export const EXECUTION_DETAIL_REFERENCE_BYTES = 1024;
/** Serialized detail of one history entry, so one item never fills a page. */
export const EXECUTION_DETAIL_MAX_BYTES = 64 * 1024;
/** wire.execution_activity_v1: one stretch of reasoning keeps its tail. */
export const EXECUTION_REASONING_TEXT_BYTES = 8 * 1024;
export const MAX_CIPHERTEXT_BYTES_PER_SECOND = 16 * 1024 * 1024;
/** Sender budget. Strictly below the Server cap so sliding-window skew cannot trip RATE_LIMITED. */
export const CIPHERTEXT_PACE_BYTES_PER_SECOND = 13 * 1024 * 1024;
/** Sender window. Longer than the Server 1000ms window so late receive stamps still overlap. */
export const CIPHERTEXT_PACE_WINDOW_MS = 1_250;
export const MAX_CONCURRENT_TRANSFERS_PER_DEVICE = 4;
export const MAX_INFLIGHT_UPLOAD_BYTES_PER_DEVICE = 64 * 1024 * 1024;
export const CONTENT_WINDOW_CHUNKS = 4;
export const MAX_HELLO_CAPABILITIES = 32;
export const MAX_SNAPSHOT_PARTS = 64;
export const MAX_SNAPSHOT_TOTAL_BYTES = 4 * 1024 * 1024;
/** Snapshots above this serialized size ship as state.snapshot.part frames
 *  instead of one oversized command result. */
export const SNAPSHOT_SPLIT_THRESHOLD_BYTES = 384 * 1024;
/** Payload bytes per part; base64url and framing stay inside the 512 KiB
 *  relay frame budget. */
export const SNAPSHOT_PART_BYTES = 256 * 1024;
export const MAX_STRING_CHARS = 16 * 1024;
export const MAX_NAME_CHARS = 256;
/** Proxy branding logos travel inside command results; capped well under the
 *  512 KiB relay frame budget after base64 expansion (4*ceil(n/3) = 174,764). */
export const MAX_PROXY_LOGO_BYTES = 128 * 1024;
export const MAX_PROXY_LOGO_BASE64_CHARS = 174_764;
export const MAX_ID_CHARS = 64;
export const MAX_ARRAY_ITEMS = 256;
export const MAX_QUEUE_ENTRIES = 64;
export const MAX_SESSION_PAGE_TURNS = 10;
export const MIN_SESSION_PAGE_TURNS = 1;
export const COMMAND_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
export const COMMAND_TIMESTAMP_SKEW_MS = 1000;
export const ENROLLMENT_TTL_MS = 5 * 60 * 1000;
export const PAIRING_TTL_MS = 5 * 60 * 1000;
export const PAIRING_MAX_FAILURES = 5;
export const PAIRING_CODE_LENGTH = 8;
export const REFRESH_SLIDING_MS = 30 * 24 * 60 * 60 * 1000;
export const REFRESH_ABSOLUTE_MS = 90 * 24 * 60 * 60 * 1000;
export const ACCESS_TOKEN_TTL_MS = 10 * 60 * 1000;
export const WS_TICKET_TTL_MS = 60 * 1000;
export const PRESENCE_LEASE_MS = 30 * 1000;
export const PRESENCE_HEARTBEAT_MS = 10 * 1000;
/** After a fresh crypto handshake the Host waits this long for a client-driven
 *  sync (resume.request or state.refresh) before pushing a full resync. */
export const SNAPSHOT_PUSH_GRACE_MS = 2 * 1000;
export const AUTH_SIGNED_AT_SKEW_MS = 5 * 60 * 1000;
export const AES_GCM_NONCE_BYTES = 12;
export const AES_GCM_KEY_BITS = 256;
export const SHA256_HEX_LENGTH = 64;

export const SNAPSHOT_REQUIRED_REASONS = [
  'crypto_resumed',
  'generation_changed',
  'gap_evicted',
  'revision_mismatch',
  'server_restart',
] as const;

export const COMMAND_STATUS_STATES = [
  'not_seen',
  'accepted',
  'succeeded',
  'failed',
  'unknown_outcome',
  'expired',
] as const;

export const SESSION_STATUSES = [
  'new',
  'running',
  'pending',
  'error',
  'done',
] as const;

export const INTERACTION_KINDS = [
  'approval',
  'question',
  'exit_plan_mode',
  'native_choice',
] as const;

export const ATTENTION_KINDS = [
  'running',
  'interaction',
  'completed',
  'failed',
] as const;

export const CAPABILITY_STATES = [
  'supported',
  'unsupported',
  'offline',
  'denied',
  'version_mismatch',
] as const;

export const DOWNLOAD_KINDS = ['attachment', 'file'] as const;

export const RELAY_NOTICE_TYPES = [
  'host.offline',
  'host.online',
  'device.revoked',
  'device.revoked.ack',
  'pairing.claimed',
  'route.not_bound',
] as const;

export const RELAY_HANDSHAKE_TYPES = [
  'crypto.offer',
  'crypto.accept',
] as const;
