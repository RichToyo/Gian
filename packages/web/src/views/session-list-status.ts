const SQLITE_NAIVE_UTC_RE = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?$/;

/** Parse a Host timestamp as UTC even if a legacy SQLite row omitted the trailing `Z`. */
export function parseHostTimestampMs(iso: string | null | undefined): number {
  if (!iso) return Number.NaN;
  const trimmed = iso.trim();
  if (!trimmed) return Number.NaN;
  if (SQLITE_NAIVE_UTC_RE.test(trimmed)) {
    return Date.parse(`${trimmed.replace(' ', 'T')}Z`);
  }
  return Date.parse(trimmed);
}

export function relTime(iso: string): string {
  const milliseconds = Date.now() - parseHostTimestampMs(iso);
  if (Number.isNaN(milliseconds)) return '';
  const minutes = Math.floor(Math.max(0, milliseconds) / 60_000);
  if (minutes < 1) return 'now';
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d`;
  const weeks = Math.floor(days / 7);
  if (weeks < 5) return `${weeks}w`;
  const months = Math.floor(days / 30);
  if (months < 12) return `${months}mo`;
  return `${Math.floor(days / 365)}y`;
}
