/**
 * Copy helpers for Settings › Slack Bridge (v0.8.2 WS-3d). Every string is
 * in the `slackBridge.*` block of i18n/en.ts; this only fills placeholders
 * (`{name}`) and picks `.one` / `.many` for counts.
 */
import { requestErrorText, type RequestContext } from './error-copy.js';

export type Translate = (key: string) => string;

/** Fills `{name}` placeholders; unknown names stay as written. */
export function fmt(t: Translate, key: string, values: Record<string, string | number> = {}): string {
  return t(key).replace(/\{(\w+)\}/g, (whole, name: string) => (name in values ? String(values[name]) : whole));
}

/** `<key>.one` for 1, `<key>.many` otherwise; `{n}` is the count. */
export function plural(t: Translate, key: string, n: number, values: Record<string, string | number> = {}): string {
  return fmt(t, `${key}.${n === 1 ? 'one' : 'many'}`, { n, ...values });
}

/** A request error's text for the user, never a request value. Host
 *  errors (`{ code, error }`) read as the friendly sentence for their code
 *  (error-copy.ts); anything else as its message. */
export function errorText(t: Translate, error: unknown, context: RequestContext = 'default'): string {
  const failure = error as { status?: unknown; code?: unknown } | null;
  if (failure && typeof failure.status === 'number' && typeof failure.code === 'string') return requestErrorText(t, error, context);
  if (error instanceof Error && error.message) return error.message;
  return t('slackBridge.common.unknownError');
}
