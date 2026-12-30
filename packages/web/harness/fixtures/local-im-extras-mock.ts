/**
 * The in-memory local IM extras (src/conversations/local-im-extras.ts) for the harness and
 * tests: everything the Host does not serve yet, answered from fixtures.
 * Never installed in the production app.
 */
import type { ForwardCard, LaterItem, LocalEdit, LocalImCapability, LocalImExtras, LocalMention, LocalOriginal, LocalPhase } from '../../src/conversations/local-im-extras.js';

export interface MockLocalImOptions {
  /** Capabilities to leave out (the gated UI). Default: all supported. */
  without?: readonly LocalImCapability[];
  mentions?: LocalMention[];
  /** Phases by channel (the full ladder, M2.H). */
  phases?: Record<string, LocalPhase[]>;
  /** Saved edits by channel. */
  edits?: Record<string, LocalEdit[]>;
  /** Refuse the next edits with this reason. */
  editFails?: string;
  /** Refuse the next deletes with this reason. */
  deleteFails?: string;
  /** Refuse this many translations first. */
  translateFails?: number;
  /** Translations never answer (the caller's timeout fires). */
  translateHangs?: boolean;
  /** Originals by channel (messages sent translated). */
  originals?: Record<string, LocalOriginal[]>;
  later?: LaterItem[];
  forwards?: ForwardCard[];
  /** Refuse the next forward with this reason. */
  forwardFails?: string;
}

export interface MockLocalImExtras extends LocalImExtras {
  /** What the UI asked for, in order (tests). */
  calls: string[];
}

export function createMockLocalImExtras(options: MockLocalImOptions = {}): MockLocalImExtras {
  const off = new Set(options.without ?? []);
  const mentions = [...(options.mentions ?? [])];
  const calls: string[] = [];
  const edits = new Map(Object.entries(options.edits ?? {}).map(([id, list]) => [id, [...list]]));
  const originals = new Map(Object.entries(options.originals ?? {}).map(([id, list]) => [id, [...list]]));
  let translateFails = options.translateFails ?? 0;
  let later = [...(options.later ?? [])];
  let forwards = [...(options.forwards ?? [])];
  return {
    calls,
    supports: capability => !off.has(capability),
    async mentions() {
      calls.push('mentions');
      return [...mentions].sort((a, b) => b.at - a.at);
    },
    async edits(channelId) {
      calls.push(`edits:${channelId}`);
      return [...(edits.get(channelId) ?? [])];
    },
    async edit(channelId, entryId, text) {
      calls.push(`edit:${channelId}:${entryId}`);
      if (options.editFails) throw new Error(options.editFails);
      const saved = { entryId, text, editedAt: Date.now() };
      edits.set(channelId, [...(edits.get(channelId) ?? []).filter(item => item.entryId !== entryId), saved]);
      return saved;
    },
    async delete(channelId, entryId) {
      calls.push(`delete:${channelId}:${entryId}`);
      if (options.deleteFails) throw new Error(options.deleteFails);
      edits.set(channelId, (edits.get(channelId) ?? []).filter(item => item.entryId !== entryId));
      return { entryId, deletedAt: Date.now() };
    },
    async capture(target) {
      calls.push(`capture:${target.channelId}:${target.rootId ?? ''}`);
      return captureFile();
    },
    async translate(input, signal) {
      calls.push(`translate:${input.purpose}:${input.channelId}:${input.entryId ?? ''}`);
      if (options.translateHangs) {
        return new Promise((_, reject) => signal?.addEventListener('abort', () => reject(new Error('aborted'))));
      }
      if (translateFails > 0) { translateFails -= 1; throw new Error('The translation service did not answer.'); }
      return { text: fixtureTranslate(input.text, input.to), from: guessLanguage(input.text), to: input.to };
    },
    async originals(channelId) {
      calls.push(`originals:${channelId}`);
      return [...(originals.get(channelId) ?? [])];
    },
    async recordOriginal(channelId, original) {
      calls.push(`recordOriginal:${channelId}:${original.entryId}`);
      originals.set(channelId, [...(originals.get(channelId) ?? []).filter(item => item.entryId !== original.entryId), original]);
    },
    async laterItems() {
      calls.push('later');
      return [...later].sort((a, b) => b.savedAt - a.savedAt);
    },
    async saveLater(item) {
      calls.push(`saveLater:${item.channelId}:${item.entryId}`);
      const saved = { ...item, id: `later-${item.channelId}-${item.entryId}`, savedAt: Date.now(), done: false };
      later = [...later.filter(other => other.id !== saved.id), saved];
      return saved;
    },
    async setLaterDone(id, done) {
      calls.push(`laterDone:${id}:${done}`);
      later = later.map(item => (item.id === id ? { ...item, done } : item));
    },
    async removeLater(id) {
      calls.push(`removeLater:${id}`);
      later = later.filter(item => item.id !== id);
    },
    async forward(input) {
      calls.push(`forward:${input.target.channelId}:${input.target.rootId ?? ''}:${input.messages.length}`);
      if (options.forwardFails) throw new Error(options.forwardFails);
      const card = { ...input, id: `forward-${forwards.length + 1}`, at: Date.now() };
      forwards = [...forwards, card];
      return card;
    },
    async forwards(channelId) {
      calls.push(`forwards:${channelId}`);
      return forwards.filter(card => card.target.channelId === channelId);
    },
    async phases(channelId) {
      calls.push(`phases:${channelId}`);
      return [...(options.phases?.[channelId] ?? [])];
    },
  };
}

/** Mentions for the harness's fixture Host (Build channel and the Inbox DM). */
export const fixtureMentions = (now = Date.now()): LocalMention[] => [
  { id: 'mention-build', channelId: 'build', rootId: null, entryId: 'question', at: now - 40 * 60_000,
    author: { kind: 'bot', id: 'review', name: 'Review' },
    text: '@You the Windows runner is back. Do you want the cache cleared before tonight’s build?' },
];

/** The full ladder on the fixture's #Build root: Inbox delegating to its
 *  Worker, Review (a same-name bot on another Gian in the rich harness) done. */
export const fixturePhases = (): Record<string, LocalPhase[]> => ({
  build: [
    { entryId: 'question', botId: 'inbox', phase: 'delegating' },
    { entryId: 'question', botId: 'review', phase: 'done' },
  ],
});

/** A small PNG standing in for a region capture (the harness and tests). */
export function captureFile(): File {
  const png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='), c => c.charCodeAt(0));
  return new File([png], 'image.png', { type: 'image/png' });
}

const KNOWN: Record<string, Record<string, string>> = {
  fr: {
    'Check the build': 'Vérifier le build',
    'Build passed.': 'Le build a réussi.',
    'Reviewed.': 'Relu.',
    'Release notes?': 'Notes de version ?',
    'Published the notes.': 'Notes publiées.',
  },
  en: {
    'Merci de publier les notes de version dans #release.': 'Please post the release notes to #release.',
    'Vérifier le build': 'Check the build',
  },
};
/** A stand-in translation: known fixture lines, else the words tagged with the target. */
export function fixtureTranslate(text: string, to: string): string {
  return KNOWN[to]?.[text.trim()] ?? `[${to}] ${text}`;
}
const guessLanguage = (text: string): string => (KNOWN.en?.[text.trim()] ? 'fr' : /\p{Script=Han}/u.test(text) ? 'zh-CN' : 'en');

/** Saved items for the harness and tests: a top-level post, a thread reply and a completed one. */
export const fixtureLater = (now = Date.now()): LaterItem[] => [
  { id: 'later-build-question', channelId: 'build', rootId: null, entryId: 'question', author: { kind: 'owner', id: 'owner', name: 'You' },
    text: 'Check the build', at: now - 3 * 3600_000, savedAt: now - 3600_000, done: false },
  { id: 'later-build-public', channelId: 'build', rootId: 'question', entryId: 'public', author: { kind: 'bot', id: 'review', name: 'Review' },
    text: 'Reviewed.', at: now - 2 * 3600_000, savedAt: now - 1800_000, done: false },
  { id: 'later-inbox-done', channelId: 'inbox-dm', rootId: 'update', entryId: 'done', author: { kind: 'bot', id: 'inbox', name: 'Inbox' },
    text: 'Published the notes.', at: now - 26 * 3600_000, savedAt: now - 25 * 3600_000, done: true },
];
