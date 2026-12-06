import { z } from 'zod';

import { AUTH_PROTOCOL, MAX_PUSH_BATCH, MAX_PUSH_CIPHERTEXT_CHARS } from './constants.js';
import { canonicalJson } from './serialize.js';
import { githubAccountIdSchema } from './account.js';
import {
  authProtocolSchema,
  base64UrlSchema,
  boundedStringSchema,
  canonicalIdSchema,
  nameSchema,
  p256PublicJwkSchema,
  sha256HexSchema,
  unixMsSchema,
} from './validation.js';

const pairingStatusSchema = z.enum([
  'pending_claim',
  'pending_confirmation',
  'confirmed',
  'rejected',
  'expired',
  'consumed',
]);

export const authRequestBase = {
  protocol: authProtocolSchema,
};

export const adminCreateEnrollmentRequestSchema = z.strictObject({
  ...authRequestBase,
  label: nameSchema.optional(),
  github_account_id: githubAccountIdSchema.optional(),
});

export const adminCreateEnrollmentResultSchema = z.strictObject({
  protocol: authProtocolSchema,
  enrollment_id: canonicalIdSchema,
  enrollment_token: boundedStringSchema,
  expires_at: unixMsSchema,
});

export const hostEnrollmentClaimRequestSchema = z.strictObject({
  ...authRequestBase,
  enrollment_token: boundedStringSchema,
  host_name: nameSchema,
  host_version: boundedStringSchema,
  host_public_key: p256PublicJwkSchema,
});

export const serverIdentitySchema = z.strictObject({
  algorithm: z.literal('P-256'),
  public_key: p256PublicJwkSchema,
  fingerprint: sha256HexSchema,
});

/** Short-lived proof from POST /api/v1/server-identity. The nonce is not a
 * response field; it is bound only inside the signed canonical payload. */
export const SERVER_IDENTITY_PROOF_TYPE = 'gian.remote.server_identity/1' as const;
export const SERVER_IDENTITY_PROOF_TTL_MS = 120_000;
export const serverIdentityNonceSchema = base64UrlSchema.min(22).max(128);
export const serverIdentityProofRequestSchema = z.strictObject({
  ...authRequestBase,
  nonce: serverIdentityNonceSchema,
});
export const serverIdentityProofResultSchema = z.strictObject({
  protocol: authProtocolSchema,
  server_identity: serverIdentitySchema,
  expires_at: unixMsSchema,
  signature: base64UrlSchema.max(256),
});

export function serverIdentityProofPayload(input: {
  nonce: string;
  fingerprint: string;
  expires_at: number;
}): string {
  return canonicalJson({
    type: SERVER_IDENTITY_PROOF_TYPE,
    nonce: input.nonce,
    fingerprint: input.fingerprint,
    expires_at: input.expires_at,
  });
}

export const enrollmentPasswordLoginRequestSchema = z.strictObject({
  ...authRequestBase,
  password: z.string().min(1).max(256),
});

export const hostEnrollmentClaimResultSchema = z.strictObject({
  protocol: authProtocolSchema,
  host_id: canonicalIdSchema,
  connector_refresh_secret: boundedStringSchema,
  server_identity: serverIdentitySchema,
});

export const controllerEnrollmentClaimRequestSchema = z.strictObject({
  ...authRequestBase,
  enrollment_token: boundedStringSchema,
  browser_installation_id: canonicalIdSchema,
  device_public_key: p256PublicJwkSchema,
  platform: nameSchema,
});

export const controllerEnrollmentClaimResultSchema = z.strictObject({
  protocol: authProtocolSchema,
  browser_installation_id: canonicalIdSchema,
  server_identity: serverIdentitySchema,
});

export const hostControllerEnrollmentClaimRequestSchema = z.strictObject({
  ...authRequestBase,
  platform: nameSchema,
});

export const controllerChallengeRequestSchema = z.strictObject({
  ...authRequestBase,
  browser_installation_id: canonicalIdSchema,
});

export const controllerChallengeResultSchema = z.strictObject({
  protocol: authProtocolSchema,
  challenge_id: canonicalIdSchema,
  challenge: boundedStringSchema,
  expires_at: unixMsSchema,
});

export const controllerLoginRequestSchema = z.strictObject({
  ...authRequestBase,
  browser_installation_id: canonicalIdSchema,
  challenge_id: canonicalIdSchema,
  signature: boundedStringSchema,
});

export const controllerLoginResultSchema = z.strictObject({
  protocol: authProtocolSchema,
  controller_access_token: boundedStringSchema,
  expires_at: unixMsSchema,
  browser_installation_id: canonicalIdSchema,
});

export const controllerMigrationChallengeRequestSchema = z.strictObject({
  ...authRequestBase,
  browser_installation_id: canonicalIdSchema,
  host_id: canonicalIdSchema,
  device_public_key: p256PublicJwkSchema,
});

export const controllerMigrationLoginRequestSchema = z.strictObject({
  ...authRequestBase,
  browser_installation_id: canonicalIdSchema,
  host_id: canonicalIdSchema,
  challenge_id: canonicalIdSchema,
  signature: boundedStringSchema,
});

export const controllerRevokeRequestSchema = z.strictObject({
  ...authRequestBase,
});

export const hostConnectorChallengeRequestSchema = z.strictObject({
  ...authRequestBase,
  host_id: canonicalIdSchema,
});

export const hostConnectorChallengeResultSchema = z.strictObject({
  protocol: authProtocolSchema,
  challenge_id: canonicalIdSchema,
  challenge: boundedStringSchema,
  expires_at: unixMsSchema,
  server_identity_fingerprint: sha256HexSchema,
  server_identity: serverIdentitySchema,
  server_identity_signature: boundedStringSchema,
});

export function serverChallengePayload(input: {
  host_id: string;
  challenge_id: string;
  challenge: string;
  expires_at: number;
  fingerprint: string;
}): string {
  return canonicalJson({
    type: 'gian.remote.server_challenge/1',
    host_id: input.host_id,
    challenge_id: input.challenge_id,
    challenge: input.challenge,
    expires_at: input.expires_at,
    fingerprint: input.fingerprint,
  });
}

export const hostConnectorLoginRequestSchema = z.strictObject({
  ...authRequestBase,
  host_id: canonicalIdSchema,
  challenge_id: canonicalIdSchema,
  signature: boundedStringSchema,
  refresh_secret: boundedStringSchema,
});

export const hostConnectorLoginResultSchema = z.strictObject({
  protocol: authProtocolSchema,
  connector_access_token: boundedStringSchema,
  refresh_secret: boundedStringSchema,
  expires_at: unixMsSchema,
});

export const hostCreatePairingRequestSchema = z.strictObject({
  ...authRequestBase,
});

export const hostCreatePairingResultSchema = z.strictObject({
  protocol: authProtocolSchema,
  grant_id: canonicalIdSchema,
  code: z.string().regex(/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/),
  grant_nonce: boundedStringSchema,
  expires_at: unixMsSchema,
});

export const pairingClaimRequestSchema = z.strictObject({
  ...authRequestBase,
  browser_installation_id: canonicalIdSchema,
  device_public_key: p256PublicJwkSchema,
  platform: nameSchema,
  user_agent: boundedStringSchema,
  controller_admission: z.literal(1).optional(),
  code: z.string().min(4).max(16).optional(),
  grant_nonce: boundedStringSchema.optional(),
}).refine(
  (value) => Boolean(value.code) !== Boolean(value.grant_nonce),
  'Claim must use exactly one of code or grant_nonce.',
);

export const pairingClaimResultSchema = z.strictObject({
  protocol: authProtocolSchema,
  pairing_id: canonicalIdSchema,
  host_id: canonicalIdSchema,
  status: z.literal('pending_confirmation'),
  crypto_connection_id: canonicalIdSchema,
});

export const pairingConfirmRequestSchema = z.strictObject({
  ...authRequestBase,
  pairing_id: canonicalIdSchema,
  decision: z.enum(['confirm', 'reject']),
});

export const pairingConfirmResultSchema = z.strictObject({
  protocol: authProtocolSchema,
  pairing_id: canonicalIdSchema,
  status: z.enum(['confirmed', 'rejected']),
  device_id: canonicalIdSchema.optional(),
  crypto_connection_id: canonicalIdSchema.optional(),
});

export const deviceChallengeRequestSchema = z.strictObject({
  ...authRequestBase,
  browser_installation_id: canonicalIdSchema,
  host_id: canonicalIdSchema,
});

export const deviceChallengeResultSchema = z.strictObject({
  protocol: authProtocolSchema,
  challenge_id: canonicalIdSchema,
  challenge: boundedStringSchema,
  expires_at: unixMsSchema,
});

export const deviceLoginRequestSchema = z.strictObject({
  ...authRequestBase,
  browser_installation_id: canonicalIdSchema,
  host_id: canonicalIdSchema,
  challenge_id: canonicalIdSchema,
  signature: boundedStringSchema,
});

export const deviceLoginResultSchema = z.strictObject({
  protocol: authProtocolSchema,
  access_token: boundedStringSchema,
  expires_at: unixMsSchema,
  device_id: canonicalIdSchema,
  host_id: canonicalIdSchema,
  crypto_connection_id: canonicalIdSchema,
  host_public_key: p256PublicJwkSchema,
});

export const sessionRefreshRequestSchema = z.strictObject({
  ...authRequestBase,
  host_id: canonicalIdSchema.optional(),
});

export const sessionRefreshResultSchema = z.strictObject({
  protocol: authProtocolSchema,
  access_token: boundedStringSchema,
  expires_at: unixMsSchema,
});

export const sessionLogoutRequestSchema = z.strictObject({
  ...authRequestBase,
});

export const sessionLogoutResultSchema = z.strictObject({
  protocol: authProtocolSchema,
  ok: z.literal(true),
});

export const wsTicketRequestSchema = z.strictObject({
  ...authRequestBase,
  host_id: canonicalIdSchema,
});

export const wsTicketResultSchema = z.strictObject({
  protocol: authProtocolSchema,
  ticket: boundedStringSchema,
  expires_at: unixMsSchema,
});

export const selfRevokeRequestSchema = z.strictObject({
  ...authRequestBase,
  host_id: canonicalIdSchema,
  signed_at: unixMsSchema,
  signature: boundedStringSchema,
});

export const selfRevokeResultSchema = z.strictObject({
  protocol: authProtocolSchema,
  host_id: canonicalIdSchema,
  status: z.enum(['revoked', 'tombstoned', 'pending_host']),
});

export const hostRevokeDeviceRequestSchema = z.strictObject({
  ...authRequestBase,
});

export function selfRevokePayload(input: { hostId: string; deviceId: string; signedAt: number }): string {
  return canonicalJson({
    action: 'self_revoke',
    host_id: input.hostId,
    device_id: input.deviceId,
    signed_at: input.signedAt,
  });
}

export const hostPresenceSchema = z.strictObject({
  host_id: canonicalIdSchema,
  name: nameSchema,
  online: z.boolean(),
  pairing_status: pairingStatusSchema,
});

export const meResultSchema = z.strictObject({
  protocol: authProtocolSchema,
  browser_installation_id: canonicalIdSchema,
  hosts: z.array(hostPresenceSchema).max(20),
});

export const hostsResultSchema = z.strictObject({
  protocol: authProtocolSchema,
  hosts: z.array(hostPresenceSchema).max(20),
});

export const healthResultSchema = z.strictObject({
  ok: z.literal(true),
  version: boundedStringSchema,
  build_id: boundedStringSchema.optional(),
});

export const hostHeartbeatRequestSchema = z.strictObject({
  ...authRequestBase,
});

export const hostUpdateProfileRequestSchema = z.strictObject({
  ...authRequestBase,
  name: nameSchema.trim().min(1),
});

export const hostHeartbeatResultSchema = z.strictObject({
  protocol: authProtocolSchema,
  lease_expires_at: unixMsSchema,
});

/** A device's APNs token for wire.push_v1 notices (device access token). */
export const devicePushTokenRequestSchema = z.strictObject({
  ...authRequestBase,
  host_id: canonicalIdSchema,
  token: z.string().regex(/^[0-9a-fA-F]{64,200}$/, 'Expected an APNs device token in hex.'),
  environment: z.enum(['sandbox', 'production']),
  /** The app's bundle id (the APNs topic). */
  topic: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9.-]{0,154}$/, 'Expected a bundle id.'),
});

export const devicePushTokenDeleteRequestSchema = z.strictObject({
  ...authRequestBase,
  host_id: canonicalIdSchema,
});

export const devicePushTokenResultSchema = z.strictObject({
  protocol: authProtocolSchema,
  ok: z.literal(true),
});

/** End-to-end encrypted notices the Host asks the Server to deliver
 *  (Host connector access token). The Server never reads them. */
export const hostPushRequestSchema = z.strictObject({
  ...authRequestBase,
  notifications: z.array(z.strictObject({
    device_id: canonicalIdSchema,
    key_id: canonicalIdSchema,
    collapse_id: z.string().min(1).max(64).regex(/^[A-Za-z0-9._:-]+$/),
    ciphertext: base64UrlSchema.max(MAX_PUSH_CIPHERTEXT_CHARS),
  })).min(1).max(MAX_PUSH_BATCH),
});

export const HOST_PUSH_STATUSES = ['sent', 'no_token', 'unregistered', 'rejected', 'failed', 'unavailable'] as const;

export const hostPushResultSchema = z.strictObject({
  protocol: authProtocolSchema,
  results: z.array(z.strictObject({
    device_id: canonicalIdSchema,
    status: z.enum(HOST_PUSH_STATUSES),
  })).max(MAX_PUSH_BATCH),
});

export type AdminCreateEnrollmentRequest = z.infer<typeof adminCreateEnrollmentRequestSchema>;
export type AdminCreateEnrollmentResult = z.infer<typeof adminCreateEnrollmentResultSchema>;
export type HostEnrollmentClaimRequest = z.infer<typeof hostEnrollmentClaimRequestSchema>;
export type HostEnrollmentClaimResult = z.infer<typeof hostEnrollmentClaimResultSchema>;
export type ControllerEnrollmentClaimRequest = z.infer<typeof controllerEnrollmentClaimRequestSchema>;
export type ControllerEnrollmentClaimResult = z.infer<typeof controllerEnrollmentClaimResultSchema>;
export type HostControllerEnrollmentClaimRequest = z.infer<typeof hostControllerEnrollmentClaimRequestSchema>;
export type ControllerChallengeRequest = z.infer<typeof controllerChallengeRequestSchema>;
export type ControllerChallengeResult = z.infer<typeof controllerChallengeResultSchema>;
export type ControllerLoginRequest = z.infer<typeof controllerLoginRequestSchema>;
export type ControllerLoginResult = z.infer<typeof controllerLoginResultSchema>;
export type ControllerMigrationChallengeRequest = z.infer<typeof controllerMigrationChallengeRequestSchema>;
export type ControllerMigrationLoginRequest = z.infer<typeof controllerMigrationLoginRequestSchema>;
export type ControllerRevokeRequest = z.infer<typeof controllerRevokeRequestSchema>;
export type HostConnectorChallengeRequest = z.infer<typeof hostConnectorChallengeRequestSchema>;
export type HostConnectorChallengeResult = z.infer<typeof hostConnectorChallengeResultSchema>;
export type HostConnectorLoginRequest = z.infer<typeof hostConnectorLoginRequestSchema>;
export type HostConnectorLoginResult = z.infer<typeof hostConnectorLoginResultSchema>;
export type HostCreatePairingRequest = z.infer<typeof hostCreatePairingRequestSchema>;
export type HostCreatePairingResult = z.infer<typeof hostCreatePairingResultSchema>;
export type PairingClaimRequest = z.infer<typeof pairingClaimRequestSchema>;
export type PairingClaimResult = z.infer<typeof pairingClaimResultSchema>;
export type PairingConfirmRequest = z.infer<typeof pairingConfirmRequestSchema>;
export type PairingConfirmResult = z.infer<typeof pairingConfirmResultSchema>;
export type DeviceChallengeRequest = z.infer<typeof deviceChallengeRequestSchema>;
export type DeviceChallengeResult = z.infer<typeof deviceChallengeResultSchema>;
export type DeviceLoginRequest = z.infer<typeof deviceLoginRequestSchema>;
export type DeviceLoginResult = z.infer<typeof deviceLoginResultSchema>;
export type SessionRefreshRequest = z.infer<typeof sessionRefreshRequestSchema>;
export type SessionRefreshResult = z.infer<typeof sessionRefreshResultSchema>;
export type SessionLogoutRequest = z.infer<typeof sessionLogoutRequestSchema>;
export type SessionLogoutResult = z.infer<typeof sessionLogoutResultSchema>;
export type WsTicketRequest = z.infer<typeof wsTicketRequestSchema>;
export type WsTicketResult = z.infer<typeof wsTicketResultSchema>;
export type SelfRevokeRequest = z.infer<typeof selfRevokeRequestSchema>;
export type SelfRevokeResult = z.infer<typeof selfRevokeResultSchema>;
export type HostRevokeDeviceRequest = z.infer<typeof hostRevokeDeviceRequestSchema>;
export type MeResult = z.infer<typeof meResultSchema>;
export type HostsResult = z.infer<typeof hostsResultSchema>;
export type HealthResult = z.infer<typeof healthResultSchema>;
export type HostHeartbeatRequest = z.infer<typeof hostHeartbeatRequestSchema>;
export type HostHeartbeatResult = z.infer<typeof hostHeartbeatResultSchema>;
export type DevicePushTokenRequest = z.infer<typeof devicePushTokenRequestSchema>;
export type DevicePushTokenDeleteRequest = z.infer<typeof devicePushTokenDeleteRequestSchema>;
export type HostPushRequest = z.infer<typeof hostPushRequestSchema>;
export type HostPushResult = z.infer<typeof hostPushResultSchema>;
export type HostPushStatus = (typeof HOST_PUSH_STATUSES)[number];
export type ServerIdentity = z.infer<typeof serverIdentitySchema>;
export type ServerIdentityProofRequest = z.infer<typeof serverIdentityProofRequestSchema>;
export type ServerIdentityProofResult = z.infer<typeof serverIdentityProofResultSchema>;

export const AUTH_PROTOCOL_NAME = AUTH_PROTOCOL;
