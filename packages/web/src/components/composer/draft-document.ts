/**
 * The stored form of a composer draft: ordered text and reference chips, and
 * the context items the chips stand for. The session composer and the New
 * Session view read and write their drafts with the same rules.
 */
import type { ComposerDocument, ComposerReferenceSegment, MessageContextItem } from '@gian/shared';
import { MAX_MESSAGE_CONTEXT_ITEMS, normalizeBrowserElementCapture, normalizeComposerDocument } from '@gian/shared';

export const EMPTY_DOCUMENT: ComposerDocument = { version: 1, segments: [] };

export function contextReferenceLabel(item: MessageContextItem): string {
  if (item.type === 'folder') return item.name;
  if (item.type === 'file') return item.name;
  if (item.type === 'session') return item.title;
  if (item.type === 'browserElement') return item.name || item.selector;
  const preview = item.text.replace(/\s+/g, ' ').trim();
  return preview.slice(0, 80) || 'Pasted text';
}

/** Chip discriminator kept on the composer segment so file/session chips
 *  keep their glyph through drafts, injection, and history replay. */
export function contextReferenceKind(item: MessageContextItem): 'file' | 'session' | undefined {
  return item.type === 'file' || item.type === 'session' ? item.type : undefined;
}

/** The chips a document still holds. A resource without its chip is not part of the draft. */
export function composerReferenceIds(document: ComposerDocument): Set<string> {
  return new Set(document.segments.flatMap(segment => (
    segment.type === 'reference' ? [segment.id] : []
  )));
}

/** The chip of a file says so, also one that undo brought back from before anybody knew what it is. */
export function asAttachments(document: ComposerDocument, files: ReadonlyArray<{ id: string }>): ComposerDocument {
  const ids = new Set(files.map(file => file.id));
  return { ...document, segments: document.segments.map(segment => (
    segment.type === 'reference' && segment.referenceType !== 'attachment' && ids.has(segment.id) ? { ...segment, referenceType: 'attachment' } : segment)) };
}

/** A document for a draft saved before documents existed: chips first, one per line, then the text. */
export function legacyDocument(
  text: string,
  attachments: readonly { id: string; name: string }[],
  contextItems: readonly MessageContextItem[],
): ComposerDocument {
  const segments: ComposerDocument['segments'] = [];
  const references: ComposerReferenceSegment[] = [
    ...attachments.map(attachment => ({
      type: 'reference' as const,
      id: attachment.id,
      referenceType: 'attachment' as const,
      label: attachment.name,
    })),
    ...contextItems.map(item => ({
      type: 'reference' as const,
      id: item.id,
      referenceType: 'context' as const,
      label: contextReferenceLabel(item),
      ...(contextReferenceKind(item) ? { kind: contextReferenceKind(item) } : {}),
    })),
  ];
  references.forEach((reference, index) => {
    segments.push(reference);
    if (index < references.length - 1 || text) segments.push({ type: 'text', text: '\n' });
  });
  if (text) segments.push({ type: 'text', text });
  return normalizeComposerDocument({ version: 1, segments }) ?? EMPTY_DOCUMENT;
}

/** Context items from storage; anything malformed is left out. */
export function draftContextItems(value: unknown): MessageContextItem[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item): MessageContextItem[] => {
    if (!item || typeof item !== 'object') return [];
    const candidate = item as Record<string, unknown>;
    if (typeof candidate.id !== 'string') return [];
    if (candidate.type === 'folder') {
      return typeof candidate.path === 'string' && typeof candidate.name === 'string'
        ? [candidate as unknown as MessageContextItem]
        : [];
    }
    if (candidate.type === 'file') {
      return typeof candidate.path === 'string' && typeof candidate.name === 'string'
        ? [candidate as unknown as MessageContextItem]
        : [];
    }
    if (candidate.type === 'pastedText'
      && typeof candidate.text === 'string'
      && typeof candidate.lineCount === 'number'
      && typeof candidate.byteSize === 'number') {
      return [candidate as unknown as MessageContextItem];
    }
    if (candidate.type === 'session'
      && typeof candidate.sessionId === 'string'
      && typeof candidate.title === 'string') {
      return [{
        type: 'session',
        id: candidate.id,
        sessionId: candidate.sessionId,
        title: candidate.title,
        ...(typeof candidate.workspaceName === 'string' ? { workspaceName: candidate.workspaceName } : {}),
      }];
    }
    if (candidate.type === 'browserElement') {
      const capture = normalizeBrowserElementCapture(candidate);
      return capture ? [{ type: 'browserElement', id: candidate.id, ...capture }] : [];
    }
    return [];
  }).slice(0, MAX_MESSAGE_CONTEXT_ITEMS);
}
