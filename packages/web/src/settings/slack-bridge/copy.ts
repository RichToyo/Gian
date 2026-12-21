/**
 * Copy helpers for Settings › Slack Bridge (v0.8.2 WS-3d). Every string is
 * in the `slackBridge.*` block of i18n/en.ts; this only fills placeholders
 * (`{name}`) and picks `.one` / `.many` for counts.
 */
export type Translate = (key: string) => string;

/** Fills `{name}` placeholders; unknown names stay as written. */
export function fmt(t: Translate, key: string, values: Record<string, string | number> = {}): string {
  return t(key).replace(/\{(\w+)\}/g, (whole, name: string) => (name in values ? String(values[name]) : whole));
}

/** `<key>.one` for 1, `<key>.many` otherwise; `{n}` is the count. */
export function plural(t: Translate, key: string, n: number, values: Record<string, string | number> = {}): string {
  return fmt(t, `${key}.${n === 1 ? 'one' : 'many'}`, { n, ...values });
}

/** A request error's text for the user, never a request value. */
export function errorText(t: Translate, error: unknown): string {
  const text = (error as { error?: unknown })?.error;
  if (typeof text === 'string' && text.trim()) return text.trim();
  if ((error as { status?: unknown })?.status === 0) return t('slackBridge.loadError.network');
  if (error instanceof Error && error.message) return error.message;
  return t('slackBridge.common.unknownError');
}
