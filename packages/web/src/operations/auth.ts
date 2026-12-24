/**
 * UI Operation Layer — Auth-domain definitions (Phase 3b of
 * `docs/archive/proposals/ui-operation-layer.md`): password login and
 * logout. Both PENDING; both entity-keyed `auth:current` (there is exactly
 * one auth session, and a second submission while one is in flight is a
 * duplicate).
 *
 * AUTH SINK: the operations never touch app state directly. `wireAuthSink`
 * (wired by `use-app-auth`, which owns the status/identity state) receives
 * the settled identity transitions:
 * - `auth.login` confirm → `signedIn(identity)`;
 * - `auth.logout` confirm → `signedOut()`.
 *
 * v0.8.4 removed the optional "Sign in with GitHub" desktop device flow
 * (`auth.githubLogin`). The Host session is the only identity.
 */
import { login, logout } from '../api.js';
import { toast } from '../feedback.js';
import { registry } from './registry.js';
import type { OperationDefinition } from './types.js';

/** The settled app identity (the operation layer's name for what
 *  `use-app-auth` re-exports as `AppIdentity`). */
export type AuthIdentity = { provider: 'host'; username: string };

/** Single auth entity — one auth session, one in-flight auth operation. */
export const AUTH_ENTITY_KEY = 'auth:current';

/** REST login/logout are quick; expiry marks the outcome unknown (§4.3). */
const REST_TIMEOUT_MS = 15_000;

/** Marker thrown when the host rejects the password — the view maps it back
 *  to `login.error.invalid` (any other error renders as a network failure). */
export const AUTH_INVALID_CREDENTIALS = 'auth.invalid';

export interface AuthSink {
  signedIn(identity: AuthIdentity): void;
  signedOut(): void;
}

let authSink: AuthSink | null = null;

export function wireAuthSink(sink: AuthSink | null): void {
  authSink = sink;
}

const authLogin: OperationDefinition<{ username: string; password: string }, { user: string }> = {
  policy: 'pending',
  entityKey: () => AUTH_ENTITY_KEY,
  execute: async input => {
    const result = await login(input.username, input.password);
    if (!result) throw new Error(AUTH_INVALID_CREDENTIALS);
    return result;
  },
  reconcile: result => authSink?.signedIn({ provider: 'host', username: result.user }),
  // The login view renders the run's error inline — no toast.
  timeoutMs: REST_TIMEOUT_MS,
};

const authLogout: OperationDefinition<{ provider: AuthIdentity['provider'] }> = {
  policy: 'pending',
  entityKey: () => AUTH_ENTITY_KEY,
  execute: async () => {
    await logout();
  },
  reconcile: () => authSink?.signedOut(),
  rollback: error => toast({ kind: 'error', message: error.message }),
  timeoutMs: REST_TIMEOUT_MS,
};

registry.register('auth.login', authLogin);
registry.register('auth.logout', authLogout);
