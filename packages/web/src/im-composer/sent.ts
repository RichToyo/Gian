/**
 * What this app sent, by entry: the chips of a message the owner just sent
 * from here. A history row carries its attachments as `{ref, name, kind}`
 * only; until the channel contract has an attachment read route (and the
 * rows carry `context_items`), the thumbnails and the folded pastes and
 * paths of a message sent from this window come from here.
 */
import type { MessageContextItem } from '@gian/shared';
import type { ImParts, ImUpload } from './model.js';

export interface SentUpload {
  ref: string;
  name: string;
  kind: 'image' | 'file';
  previewUrl: string | null;
}

export interface SentParts {
  /** Image previews by attachment name. */
  previews: ReadonlyMap<string, string>;
  /** Optimistic upload chips before/while history refetches server attachments. */
  uploads: readonly SentUpload[];
  context: readonly MessageContextItem[];
  /** Pastes stored as text attachments, by attachment name. */
  pastes: ReadonlyMap<string, NonNullable<ImUpload['paste']>>;
}

const sent = new Map<string, SentParts>();
const MAX = 200;

export function rememberSent(entryId: string, parts: ImParts): void {
  if (parts.uploads.length + parts.pastes.length + parts.paths.length === 0) return;
  const previews = new Map(parts.uploads.flatMap(upload => (upload.previewUrl ? [[upload.name, upload.previewUrl] as const] : [])));
  const pastes = new Map(parts.uploads.flatMap(upload => (upload.paste ? [[upload.name, upload.paste] as const] : [])));
  const uploads: SentUpload[] = parts.uploads.map(upload => ({
    ref: upload.id,
    name: upload.name,
    kind: upload.kind,
    previewUrl: upload.previewUrl,
  }));
  sent.set(entryId, { previews, uploads, context: [...parts.pastes, ...parts.paths], pastes });
  if (sent.size > MAX) {
    const oldest = sent.keys().next().value;
    if (oldest !== undefined) {
      for (const url of sent.get(oldest)?.previews.values() ?? []) if (typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(url);
      sent.delete(oldest);
    }
  }
}

export const sentParts = (entryId: string): SentParts | null => sent.get(entryId) ?? null;

/** Tests. */
export function clearSent(): void { sent.clear(); }
