import type { GianScreenshotCapture } from '@gian/shared';
import { desktopBridge } from '../desktop-bridge.js';
import { unsupportedLocalImExtras, type LocalImExtras, type LocalOriginal, type LocalPhase } from './local-im-extras.js';

export class ImRequestError extends Error {
  constructor(readonly status: number) { super('IM request failed (' + status + ')'); }
}

export async function imRequest<T>(path: string, method = 'GET', body?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch('/api/im/' + path, {
    method, cache: 'no-store', ...(signal ? { signal } : {}),
    ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new ImRequestError(response.status);
  return response.json();
}

const translation = (channel: string) => encodeURIComponent(channel) + '/translation/';
const cache = new Map<string, Map<string, LocalOriginal>>();

function originals(channel: string) {
  let records = cache.get(channel);
  if (!records) {
    records = new Map<string, LocalOriginal>();
    try {
      const saved = JSON.parse(localStorage.getItem('gian.im.originals:' + channel) ?? '[]');
      for (const item of saved) {
        if (typeof item?.entryId === 'string' && typeof item.original === 'string'
          && typeof item.from === 'string' && typeof item.to === 'string') records.set(item.entryId, item);
      }
    } catch { /* Storage unavailable or invalid. */ }
    cache.set(channel, records);
  }
  return records;
}

type CaptureTarget = { channelId: string; rootId: string | null };
let pending: (CaptureTarget & { finish(file: File | null): void }) | undefined;

export function finishImCapture({ target, filename, bytes, mime }: GianScreenshotCapture) {
  if (target.kind !== 'im' || !pending || pending.channelId !== target.channelId
    || pending.rootId !== (target.rootId ?? null)) return;
  pending.finish(new File([new Uint8Array(bytes)], filename, { type: mime }));
}

const phases = new Set(['picked_up', 'thinking', 'working', 'delegating', 'needs_you', 'done', 'failed']);

export const hostImExtras: LocalImExtras = {
  ...unsupportedLocalImExtras,
  supports: capability => capability === 'translation' || capability === 'phases'
    || (capability === 'capture' && Boolean(desktopBridge()?.screenshot)),

  async capture(target) {
    const api = desktopBridge()?.screenshot;
    if (!api || pending) return null;
    return new Promise<File | null>(resolve => {
      const finish = (file: File | null) => {
        if (pending?.finish !== finish) return;
        pending = undefined;
        off?.();
        resolve(file);
      };
      const off = api.onImCancelled?.(() => finish(null));
      pending = { ...target, finish };
      void api.start({ kind: 'im', ...target }).then(result => {
        if (!result.ok) finish(null);
      }, () => finish(null));
    });
  },

  async phases(channel, signal) {
    type Row = Partial<LocalPhase> & { message_id?: string; bot_member_id?: string };
    const data = await imRequest<{ items?: Row[]; receipts?: Row[] }>(
      'conversations/' + encodeURIComponent(channel) + '/receipts', 'GET', undefined, signal);
    const list = Array.isArray(data.items) ? data.items : data.receipts;
    const result: LocalPhase[] = [];
    for (const row of Array.isArray(list) ? list : []) {
      const entryId = row?.entryId ?? row?.message_id;
      const botId = row?.botId ?? row?.bot_member_id;
      const phase = row?.phase;
      if (typeof entryId === 'string' && typeof botId === 'string' && phase && phases.has(phase)) {
        result.push({ entryId, botId, phase });
      }
    }
    return result;
  },

  translationState: (channel, signal) => imRequest(translation(channel) + 'state', 'GET', undefined, signal),
  setTranslation: (channel, enabled) => imRequest(translation(channel) + 'state', 'PATCH', { enabled }),

  async translate({ channelId, text, purpose, entryId, to }, signal) {
    const path = translation(channelId) + 'requests';
    const requestId = crypto.randomUUID();
    const cancel = () => { void imRequest(path + '/' + requestId, 'DELETE').catch(() => undefined); };
    signal?.throwIfAborted();
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      const result = await imRequest<{ text: string; targetLanguage: string }>(path, 'POST',
        { requestId, text, purpose, sourceId: entryId }, signal);
      if (typeof result.text !== 'string' || !result.text.trim()) throw new Error('Empty translation');
      return { text: result.text, from: '', to: result.targetLanguage || to };
    } finally {
      signal?.removeEventListener('abort', cancel);
    }
  },

  async originals(channel) { return [...originals(channel).values()]; },
  async recordOriginal(channel, original) {
    const records = originals(channel);
    records.set(original.entryId, original);
    try {
      localStorage.setItem('gian.im.originals:' + channel, JSON.stringify([...records.values()]));
    } catch { /* Keep the in-memory copy. */ }
  },
};
