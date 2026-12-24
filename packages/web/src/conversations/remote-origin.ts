/**
 * Remote member origins without the retired Company IM label (v0.8.4).
 *
 * The Host labels a remote member that has no host label of its own with
 * the placeholder "Company IM" (imv2 `pa_bridge.go`). Company IM is gone
 * from the app, so a Host that still reports such members (an install that
 * was enrolled before) must not surface the name as an `@ Company IM`
 * badge. The member itself still renders, with its name and avatar, under
 * the neutral "Remote" label. Real host labels (a Slack Bridge peer's
 * "Slack", another Gian's device name) pass through untouched.
 *
 * Applied where remote members enter the web app: the channel directory,
 * history and thread pages (conversations-http.ts), the remote bot
 * directory (operations/groups.ts) and Start DM's member search.
 */

/** The Host's placeholder `environmentName` (and `host_label`) for a remote member with no host label. */
export const RETIRED_COMPANY_IM_LABEL = 'Company IM';
/** What the app shows instead (matches `im.startDm.remoteFallback`). */
export const REMOTE_FALLBACK_LABEL = 'Remote';

const LABEL_KEYS = new Set(['environmentName', 'host_label']);

/**
 * Returns `value` with every `environmentName` / `host_label` equal to the
 * retired placeholder replaced by "Remote". Copy-on-write: untouched
 * branches keep their identity, and a value without the placeholder comes
 * back as the same reference.
 */
export function relabelRetiredCompanyIm<T>(value: T): T {
  return relabel(value, 0) as T;
}

const MAX_DEPTH = 32;

function relabel(value: unknown, depth: number): unknown {
  if (depth > MAX_DEPTH || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    let copy: unknown[] | null = null;
    for (let index = 0; index < value.length; index += 1) {
      const next = relabel(value[index], depth + 1);
      if (next !== value[index]) {
        copy ??= value.slice();
        copy[index] = next;
      }
    }
    return copy ?? value;
  }
  const record = value as Record<string, unknown>;
  let copy: Record<string, unknown> | null = null;
  for (const [key, child] of Object.entries(record)) {
    const next = LABEL_KEYS.has(key) && child === RETIRED_COMPANY_IM_LABEL
      ? REMOTE_FALLBACK_LABEL
      : relabel(child, depth + 1);
    if (next !== child) {
      copy ??= { ...record };
      copy[key] = next;
    }
  }
  return copy ?? value;
}
