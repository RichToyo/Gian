/**
 * Company IM failures. Every adapter method resolves to an `ImResult`; it
 * never throws for an expected failure. Codes are the Host's fixed list
 * (S3/S5/S6 `companyImErrorSchema`) plus `UNSUPPORTED` for operations that
 * have no Host route yet.
 *
 * R6-D3: `IM_UNAVAILABLE` (unreachable server, existing key, failed secure
 * storage), a failed fetch and an unreadable answer share one message.
 * R6-D9: a revoked device and an offboarded account share "Access ended".
 */
import type { ImConnectionState, ImStatus } from './types.js';

export const HOST_ERROR_CODES = [
  'IM_NOT_FOUND', 'IM_NOT_ENROLLED', 'IM_RECONCILIATION_REQUIRED', 'IM_BUSY',
  'IM_DISABLED', 'IM_LOCAL_ONLY', 'INVALID_ARGUMENT', 'ALREADY_ENROLLED', 'ENROLLMENT_IN_PROGRESS',
  'ENROLLMENT_CODE_INVALID', 'ENROLLMENT_CODE_EXPIRED', 'ENROLLMENT_CODE_CONSUMED', 'IM_UNAVAILABLE',
] as const;
export type ImHostErrorCode = typeof HOST_ERROR_CODES[number];
export type ImErrorCode = ImHostErrorCode | 'UNSUPPORTED';

export interface ImFailure {
  code: ImErrorCode;
  /** HTTP status when the Host answered; absent for client-side checks. */
  status?: number;
  /** For `UNSUPPORTED`: the adapter operation that has no Host route. */
  operation?: string;
}

export type ImResult<T> = { ok: true; value: T } | { ok: false; error: ImFailure };

export const ok = <T>(value: T): ImResult<T> => ({ ok: true, value });
export const fail = <T = never>(code: ImErrorCode, extra: Omit<ImFailure, 'code'> = {}): ImResult<T> =>
  ({ ok: false, error: { code, ...extra } });
export const unsupported = <T = never>(operation: string): ImResult<T> => fail('UNSUPPORTED', { operation });

export function isHostErrorCode(value: unknown): value is ImHostErrorCode {
  return typeof value === 'string' && (HOST_ERROR_CODES as readonly string[]).includes(value);
}

export const IM_UNAVAILABLE_MESSAGE = "Couldn't reach the company server, or setup didn't finish on this Mac. Try again in a moment.";
export const ACCESS_ENDED_TITLE = 'Access ended';
export const ACCESS_ENDED_MESSAGE = 'This Mac can no longer use company IM. The device was removed or your company account ended. Ask your admin for a new code, or remove this Mac.';

const MESSAGES: Record<ImErrorCode, string> = {
  IM_UNAVAILABLE: IM_UNAVAILABLE_MESSAGE,
  IM_DISABLED: 'Company IM is not available in this build.',
  IM_LOCAL_ONLY: 'Company IM can only be managed from this Mac.',
  IM_NOT_ENROLLED: 'This Mac is not enrolled in company IM.',
  IM_NOT_FOUND: 'That conversation is gone or you are no longer in it.',
  IM_BUSY: 'Another company IM change is still running. Try again in a moment.',
  IM_RECONCILIATION_REQUIRED: "Some bots couldn't be removed from the server yet. Retry them first.",
  INVALID_ARGUMENT: 'Check the details and try again.',
  ALREADY_ENROLLED: 'This Mac is already enrolled.',
  ENROLLMENT_IN_PROGRESS: 'Enrollment is already in progress.',
  ENROLLMENT_CODE_INVALID: "That code isn't valid. Check it, or ask your admin for a new one.",
  ENROLLMENT_CODE_EXPIRED: 'That code expired. Ask your admin for a fresh code.',
  ENROLLMENT_CODE_CONSUMED: 'That code was already used. Ask your admin for a fresh code.',
  UNSUPPORTED: 'Not available yet: the Host does not support this for company IM.',
};

export function failureMessage(error: ImFailure): string {
  return MESSAGES[error.code] ?? IM_UNAVAILABLE_MESSAGE;
}

/** The single coarse connection view the UI renders (Connection row, IM views). */
export type ImConnectionView =
  | 'disabled' | 'unenrolled' | 'connected' | 'connecting' | 'disconnected' | 'access-ended';

export function connectionView(status: ImStatus | null | undefined): ImConnectionView {
  if (!status) return 'connecting';
  if (status.state !== 'enrolled') return status.state;
  return connectionStateView(status.connectionState);
}

export function connectionStateView(state: ImConnectionState): ImConnectionView {
  switch (state) {
    case 'connected': return 'connected';
    case 'auth_failed': return 'access-ended';
    case 'disconnected': return 'disconnected';
    default: return 'connecting';
  }
}

export const CONNECTION_LABEL: Record<ImConnectionState, string> = {
  connected: 'Connected',
  connecting: 'Connecting',
  syncing: 'Syncing',
  reconnecting: 'Reconnecting',
  disconnected: 'Disconnected',
  auth_failed: ACCESS_ENDED_TITLE,
};
