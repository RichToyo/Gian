export type Capability =
  | 'reactions'
  | 'attachments'
  | 'unread'
  | 'also_send'
  | 'asks'
  | 'home'
  | 'threads'
  | 'search'
  | 'edit'
  | 'receipts';

export const CAPABILITIES: readonly Capability[] = [
  'reactions',
  'attachments',
  'unread',
  'also_send',
  'asks',
  'home',
  'threads',
  'search',
  'edit',
  'receipts',
];

export type ErrorCode =
  | 'INVALID_CREDENTIALS'
  | 'SESSION_EXPIRED'
  | 'SESSION_REVOKED'
  | 'INVITE_INVALID'
  | 'ALREADY_INITIALIZED'
  | 'ALREADY_ANSWERED'
  | 'RATE_LIMITED'
  | 'FORBIDDEN'
  | 'TOTP_REBIND_REQUIRED'
  | 'VALIDATION_ERROR'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'HANDLE_TAKEN';

export interface ErrorEnvelope {
  error: APIError;
}

export interface APIError {
  code: ErrorCode;
  message: string;
  /** Some routes add a human-readable detail next to the message. */
  detail?: string;
  details?: unknown;
}

export interface Company {
  id: string;
  name: string;
  logo_url: string | null;
}

export interface MemberLook {
  kind?: string;
  letter?: string;
  color?: string;
  image?: string;
  dataUrl?: string;
}

export interface MemberMetadata {
  look?: MemberLook;
  [key: string]: unknown;
}

export interface Member {
  id: string;
  kind: 'human' | 'bot' | 'system';
  handle: string;
  display_name: string;
  avatar_url: string | null;
  role?: 'owner' | 'member' | null;
  status: 'active' | 'offboarded';
  presence?: 'online' | 'offline' | 'unknown';
  host_device_id?: string | null;
  host_label?: string | null;
  last_active_at?: string | null;
  metadata?: MemberMetadata | null;
}

export interface AuthConfigResponse {
  mode: 'multi';
  company: Company | null;
  bootstrap_required: boolean;
  allow_registration: boolean;
  member_login: boolean;
}

export interface BootstrapVerifyTokenRequest {
  token: string;
}

export interface SetupResponse {
  setup_id: string;
  expires_at: string;
}

export interface BootstrapRequest {
  setup_id: string;
  company_name: string;
  display_name: string;
  handle: string;
  email: string | null;
  password: string;
}

export interface RegisterVerifyRequest {
  invite: string;
}

export interface RegisterRequest {
  setup_id: string;
  display_name: string;
  handle: string;
  email: string | null;
  password: string;
}

export interface LoginRequest {
  company: string;
  identifier?: string;
  password: string;
  totp_code?: string;
  recovery_code?: string;
}

export interface LoginResponse {
  authenticated: boolean;
  must_rebind_totp: boolean;
  restricted: 'totp_rebind' | null;
}

export interface TOTPSetupRequest {
  setup_id?: string;
}

export interface TOTPSetupResponse {
  secret: string;
  otpauth_url: string;
  qr_code_data_url: string;
}

export interface TOTPConfirmRequest {
  setup_id?: string;
  code: string;
}

export interface TOTPConfirmResponse {
  recovery_codes: string[];
  session?: SessionResponse;
}

export interface TOTPRebindRequest {
  password: string;
  totp_code: string;
}

export interface RecoveryRegenerateRequest {
  password: string;
  totp_code: string;
}

export interface RecoveryRegenerateResponse {
  recovery_codes: string[];
}

export interface SessionResponse {
  session_id: string;
  company: Company;
  member: Member;
  role: 'owner' | 'member';
  expires_at: string;
  absolute_expires_at: string;
  server_time: string;
  csrf_token: string;
  capabilities: Capability[];
  must_rebind_totp: boolean;
  latest_seq: number;
}

export interface EmptyResponse {
  ok: boolean;
}

export interface ReadCursor {
  conversation_id: string;
  member_id: string;
  last_read_message_id: string | null;
  updated_at: string;
}

export interface Reaction {
  emoji: string;
  count: number;
  mine: boolean;
  member_ids: string[];
}

export interface Attachment {
  id: string;
  conversation_id: string;
  uploader_id: string;
  message_id: string | null;
  name: string;
  mime: string;
  size: number;
  url: string;
  thumbnail_url: string | null;
  created_at: string;
  expires_at: string | null;
}

export interface AskOption {
  id: string;
  label: string;
  style?: 'default' | 'primary' | 'danger';
}

export type AskStatus =
  | 'pending'
  | 'awaiting_device'
  | 'answered'
  | 'answered_elsewhere'
  | 'expired'
  | 'cancelled';

export interface Ask {
  id: string;
  conversation_id: string;
  message_id: string;
  recipient_id: string;
  source_member_id: string;
  source_host_label: string | null;
  question: string;
  description: string | null;
  options: AskOption[];
  allow_text: boolean;
  required_text: boolean;
  status: AskStatus;
  selected_option_id: string | null;
  answer_text: string | null;
  answered_by: string | null;
  answered_at: string | null;
  expires_at: string;
}

export interface Message {
  id: string;
  conversation_id: string;
  sender_member_id: string;
  client_msg_id: string;
  kind: 'text' | 'ask' | 'security_notice';
  body: string;
  root_id: string | null;
  mentions: string[];
  reply_count: number;
  last_reply_at: string | null;
  also_send: boolean;
  created_at: string;
  edited_at: string | null;
  reactions: Reaction[];
  attachments: Attachment[];
  ask?: Ask;
}

export interface ConversationSummary {
  id: string;
  kind: 'channel' | 'dm';
  name: string | null;
  topic: string | null;
  dm_key?: string | null;
  is_security?: boolean;
  peer?: Member | null;
  discoverable: boolean;
  archived_at: string | null;
  members: Member[];
  last_message: Message | null;
  read_cursor: ReadCursor | null;
  unread_count: number;
  mention_count: number;
  thread_unread_count: number;
  pending_ask_count: number;
}

export interface ConversationsResponse {
  conversations: ConversationSummary[];
}

export interface CreateConversationRequest {
  name: string;
  topic: string | null;
  member_ids: string[];
  discoverable: boolean;
}

export interface CreateDMRequest {
  peer_member_id: string;
}

export interface ConversationResponse {
  conversation: ConversationSummary;
  members?: Member[];
  read_cursors?: ReadCursor[];
  created?: boolean;
}

export interface UpdateConversationRequest {
  name?: string;
  topic?: string;
  discoverable?: boolean;
}

export interface MembersRequest {
  member_ids: string[];
}

export interface MembersResponse {
  members: Member[];
}

export interface AddMembersResponse {
  conversation: ConversationSummary;
  added_member_ids: string[];
}

export interface RemoveMemberResponse {
  conversation: ConversationSummary;
  removed_member_id: string;
}

export interface MessagesResponse {
  messages: Message[];
  has_more: boolean;
}

export interface SendMessageRequest {
  client_msg_id: string;
  body: string;
  root_id: string | null;
  mentions: string[];
  attachment_ids: string[];
  also_send: boolean;
}

export interface MessageResponse {
  message: Message;
}

export interface EditMessageRequest {
  body: string;
  mentions: string[];
}

export interface MarkReadRequest {
  last_read_message_id: string;
}

export interface ReadCursorResponse {
  read_cursor: ReadCursor;
}

export interface ReactionRequest {
  emoji: string;
  on: boolean;
}

export interface ReactionsResponse {
  reactions: Reaction[];
}

export interface AttachmentResponse {
  attachment: Attachment;
}

export interface SearchResponse {
  messages: Message[];
  has_more: boolean;
}

export interface HomeResponse {
  messages: Message[];
  asks: Ask[];
}

export interface ThreadsResponse {
  roots: Message[];
  has_more: boolean;
}

export interface ThreadFollowRequest {
  following: boolean;
}

export type EventType =
  | 'message.created'
  | 'message.updated'
  | 'conversation.created'
  | 'conversation.updated'
  | 'member.updated'
  | 'read.updated'
  | 'reaction.updated'
  | 'attachment.created'
  | 'attachment.updated'
  | 'attachment.deleted'
  | 'ask.updated'
  | 'ask.answered'
  | 'ask.acked'
  | 'ask.expired'
  | 'ask.cancelled'
  | 'receipt.updated';

export const EVENT_TYPES: readonly EventType[] = [
  'message.created',
  'message.updated',
  'conversation.created',
  'conversation.updated',
  'member.updated',
  'read.updated',
  'reaction.updated',
  'attachment.created',
  'attachment.updated',
  'attachment.deleted',
  'ask.updated',
  'ask.answered',
  'ask.acked',
  'ask.expired',
  'ask.cancelled',
  'receipt.updated',
];

export const MESSAGE_KIND_SECURITY_NOTICE = 'security_notice' as const;

export interface WebEvent<T = unknown> {
  seq: number;
  type: EventType;
  conversation_id: string | null;
  message_id: string | null;
  data: T;
  created_at: string;
}

export interface EventsResponse {
  events: WebEvent[];
  next_seq: number;
  latest_seq: number;
  has_more: boolean;
}

export interface UpdateProfileRequest {
  display_name: string;
  avatar_url: string | null;
}

export interface MemberResponse {
  member: Member;
}

export interface AnswerAskRequest {
  answer_id: string;
  option_id: string;
  text?: string;
}

export interface AskResponse {
  ask: Ask;
}

export interface PublishAskRequest {
  ask_id: string;
  recipient_id: string;
  source_member_id: string;
  question: string;
  description: string | null;
  options: AskOption[];
  allow_text: boolean;
  required_text: boolean;
  expires_at: string;
}

export interface PendingAsksResponse {
  asks: Ask[];
}

export interface AckAskRequest {
  status: AskStatus;
  selected_option_id: string | null;
  answer_text: string | null;
  answered_by: string | null;
  answered_at: string | null;
}

export interface TOTPConfirmation {
  totp_code: string;
}

export interface AdminMember {
  member: Member;
  device_count: number;
  session_count: number;
  current: boolean;
}

export interface AdminMembersResponse {
  members: AdminMember[];
  next_cursor: string | null;
}

export interface Device {
  id: string;
  member_id: string;
  label: string;
  platform: string;
  enrolled_at: string;
  last_active_at: string | null;
  bot_count: number;
  revoked_at: string | null;
}

export interface DevicesResponse {
  devices: Device[];
}

export interface WebSession {
  id: string;
  member_id: string;
  device_label: string;
  ip: string | null;
  user_agent: string | null;
  created_at: string;
  last_active_at: string;
  expires_at: string;
  current: boolean;
}

export interface WebSessionsResponse {
  sessions: WebSession[];
}

export interface OffboardRequest {
  totp_code: string;
  confirm_handle: string;
}

export interface Invite {
  id: string;
  purpose: 'web_register' | 'desktop_enrollment';
  target_name: string | null;
  target_handle: string | null;
  target_member_id: string | null;
  code_suffix: string;
  issued_by: string;
  created_at: string;
  expires_at: string;
  /** Gian-IM sends "active" for a usable invite; "unused" is the older name for the same state. */
  status: 'active' | 'unused' | 'used' | 'expired' | 'revoked';
}

export interface InvitesResponse {
  invites: Invite[];
  next_cursor: string | null;
}

export interface CreateInviteRequest {
  purpose: 'web_register' | 'desktop_enrollment';
  target_name: string | null;
  target_handle: string | null;
  target_member_id: string | null;
  ttl_seconds: number;
}

export interface CreateInviteResponse {
  invite: Invite;
  code: string;
}

export interface AdminChannelsResponse {
  channels: ConversationSummary[];
  next_cursor: string | null;
}

export interface ArchiveChannelResponse {
  conversation: ConversationSummary;
}

export interface DeleteChannelRequest {
  totp_code: string;
  confirm_name: string;
}

export interface Bot {
  member: Member;
  owner_member_id: string;
  host_device_id: string;
  host_label: string;
  presence: 'online' | 'offline' | 'unknown';
  last_active_at: string | null;
  external_channels_allowed: boolean;
  external_channels_pending: boolean;
}

export interface BotsResponse {
  bots: Bot[];
}

export interface ExternalChannelsRequest {
  allowed: boolean;
}

export interface BotResponse {
  bot: Bot;
}

export interface AuditEvent {
  id: string;
  actor_id: string | null;
  action: string;
  target_type: string | null;
  target_id: string | null;
  result: 'success' | 'failure';
  ip: string | null;
  user_agent: string | null;
  changes: Record<string, { before: unknown; after: unknown }>;
  created_at: string;
}

export interface AuditResponse {
  events: AuditEvent[];
  next_cursor: string | null;
}

export interface Settings {
  name: string;
  logo_url: string | null;
  allow_registration: boolean;
  allow_new_devices: boolean;
  max_attachment_bytes: number;
}

export interface SettingsResponse {
  settings: Settings;
}

export interface UpdateSettingsRequest {
  name?: string;
  allow_registration?: boolean;
  allow_new_devices?: boolean;
  max_attachment_bytes?: number;
}
