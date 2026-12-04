import type { TranslationPreferences } from '@gian/shared';

export interface TranslationKeyAccess {
  getTranslationKey(signal?: AbortSignal): Promise<string | null>;
  setTranslationKey(key: string | null): Promise<void>;
}

// /v1/models only proves visibility. Extend this map only when the model
// documentation confirms text input/output with Responses and its lowest
// supported reasoning effort.
const TEXT_RESPONSE_MODEL_EFFORT: Readonly<Record<string, 'none' | 'low'>> = {
  'gpt-6-astra': 'low',
  'gpt-6.1-sol': 'none',
  'gpt-6.1-terra': 'none',
  'gpt-6-luna': 'none',
};

const TRANSLATION_JSON_SCHEMA = {
  type: 'json_schema',
  name: 'translation_result',
  strict: true,
  schema: {
    type: 'object',
    properties: {
      translations: {
        type: 'array',
        items: { type: 'string' },
      },
    },
    required: ['translations'],
    additionalProperties: false,
  },
} as const;

const DEFAULT_RETRY_DELAYS_MS = [500, 1_500] as const;
const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_RETRY_AFTER_MS = 5_000;
const SAFE_TOKEN_RE = /^[A-Za-z0-9_.-]{1,64}$/;

export interface OpenAITranslationOptions {
  retryDelaysMs?: readonly number[];
  timeoutMs?: number;
  log?: (message: string) => void;
}

function safeToken(value: unknown): string | undefined {
  return typeof value === 'string' && SAFE_TOKEN_RE.test(value) ? value : undefined;
}

function safeErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const record = error as { code?: unknown; cause?: unknown };
  const causeCode = record.cause && typeof record.cause === 'object'
    ? safeToken((record.cause as { code?: unknown }).code)
    : undefined;
  return causeCode ?? safeToken(record.code);
}

async function readSafeOpenAIErrorCode(response: Response): Promise<string | undefined> {
  try {
    const body: unknown = await response.json();
    if (!body || typeof body !== 'object') return undefined;
    const error = (body as { error?: unknown }).error;
    if (!error || typeof error !== 'object') return undefined;
    const record = error as { code?: unknown; type?: unknown };
    return safeToken(record.code) ?? safeToken(record.type);
  } catch {
    return undefined;
  }
}

function retryDelayFor(response: Response | undefined, fallbackMs: number): number {
  const header = response?.headers.get('retry-after')?.trim();
  if (header && /^\d+(?:\.\d+)?$/.test(header)) {
    const ms = Math.round(Number(header) * 1_000);
    if (Number.isFinite(ms) && ms > 0) return Math.min(Math.max(ms, fallbackMs), MAX_RETRY_AFTER_MS);
  }
  return fallbackMs;
}

function isRetryableStatus(status: number, errorCode?: string): boolean {
  if (status === 429) return errorCode !== 'insufficient_quota';
  return status === 408 || status === 500 || status === 502 || status === 503 || status === 504;
}

function sleepWithAbort(ms: number, signal: AbortSignal, timeout: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new Error('Translation cancelled.'));
  if (timeout.aborted) return Promise.reject(new Error('Translation timed out.'));
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onCancel);
      timeout.removeEventListener('abort', onTimeout);
    };
    const onCancel = () => { cleanup(); reject(new Error('Translation cancelled.')); };
    const onTimeout = () => { cleanup(); reject(new Error('Translation timed out.')); };
    const timer = setTimeout(() => { cleanup(); resolve(); }, ms);
    signal.addEventListener('abort', onCancel, { once: true });
    timeout.addEventListener('abort', onTimeout, { once: true });
  });
}

export async function listOpenAITextModels(keys: TranslationKeyAccess, signal: AbortSignal, fetcher: typeof fetch = fetch): Promise<string[]> {
  const key = await keys.getTranslationKey(signal);
  if (signal.aborted) throw new Error('Model lookup cancelled.');
  if (!key) throw new Error('Configure an OpenAI API key first.');
  let response: Response;
  try {
    response = await fetcher('https://api.openai.com/v1/models', {
      headers: { authorization: `Bearer ${key}` }, redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
    });
  } catch { throw new Error('Could not retrieve the OpenAI model catalog.'); }
  if (!response.ok) throw new Error(`OpenAI model catalog request failed (HTTP ${response.status}).`);
  const data: unknown = await response.json();
  if (!data || typeof data !== 'object' || !Array.isArray((data as { data?: unknown }).data)) {
    throw new Error('Invalid OpenAI model catalog.');
  }
  return [...new Set((data as { data: unknown[] }).data.flatMap(item => {
    if (!item || typeof item !== 'object') return [];
    const id = (item as { id?: unknown }).id;
    return typeof id === 'string' && Object.hasOwn(TEXT_RESPONSE_MODEL_EFFORT, id) ? [id] : [];
  }))].sort();
}

export function createOpenAITranslationModel(
  keys: Pick<TranslationKeyAccess, 'getTranslationKey'>,
  fetcher: typeof fetch = fetch,
  options: OpenAITranslationOptions = {},
) {
  const retryDelaysMs = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const log = options.log ?? (message => console.warn(message));
  return async (preferences: TranslationPreferences, prompt: string, signal: AbortSignal, instructions?: string): Promise<string> => {
    if (signal.aborted) throw new Error('Translation cancelled.');
    const key = await keys.getTranslationKey(signal);
    if (signal.aborted) throw new Error('Translation cancelled.');
    if (!key) throw new Error('Configure an OpenAI API key in translation settings.');
    const timeout = AbortSignal.timeout(timeoutMs);
    const requestSignal = AbortSignal.any([signal, timeout]);
    const reasoningEffort = Object.hasOwn(TEXT_RESPONSE_MODEL_EFFORT, preferences.model)
      ? TEXT_RESPONSE_MODEL_EFFORT[preferences.model]
      : undefined;
    const body = JSON.stringify({
      model: preferences.model,
      input: prompt,
      store: false,
      ...(instructions ? { instructions } : {}),
      ...(reasoningEffort ? { reasoning: { effort: reasoningEffort } } : {}),
      text: { format: TRANSLATION_JSON_SCHEMA },
    });
    const maxAttempts = retryDelaysMs.length + 1;
    const modelLabel = safeToken(preferences.model) ?? 'unknown';
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const startedAt = Date.now();
      let response: Response;
      try {
        response = await fetcher('https://api.openai.com/v1/responses', {
          method: 'POST', redirect: 'error', signal: requestSignal,
          headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
          body,
        });
      } catch (error) {
        if (signal.aborted) throw new Error('Translation cancelled.');
        const durationMs = Date.now() - startedAt;
        if (timeout.aborted) {
          log(`[translation:openai] model=${modelLabel} attempt=${attempt + 1}/${maxAttempts} timed out after ${durationMs}ms`);
          throw new Error('Translation timed out.');
        }
        const code = safeErrorCode(error) ?? 'network_error';
        log(`[translation:openai] model=${modelLabel} attempt=${attempt + 1}/${maxAttempts} fetch failed code=${code} durationMs=${durationMs}`);
        if (attempt < retryDelaysMs.length) {
          await sleepWithAbort(retryDelaysMs[attempt]!, signal, timeout);
          continue;
        }
        throw new Error('Could not reach the OpenAI translation service.');
      }
      if (!response.ok) {
        const errorCode = await readSafeOpenAIErrorCode(response);
        const durationMs = Date.now() - startedAt;
        log(`[translation:openai] model=${modelLabel} attempt=${attempt + 1}/${maxAttempts} http=${response.status}${errorCode ? ` code=${errorCode}` : ''} durationMs=${durationMs}`);
        if (attempt < retryDelaysMs.length && isRetryableStatus(response.status, errorCode)) {
          await sleepWithAbort(retryDelayFor(response, retryDelaysMs[attempt]!), signal, timeout);
          continue;
        }
        if (response.status === 429 && errorCode === 'insufficient_quota') {
          throw new Error('OpenAI translation request failed (HTTP 429: insufficient quota).');
        }
        throw new Error(`OpenAI translation request failed (HTTP ${response.status}).`);
      }
      let data: unknown;
      try { data = await response.json(); } catch {
        if (signal.aborted) throw new Error('Translation cancelled.');
        const durationMs = Date.now() - startedAt;
        if (timeout.aborted) {
          log(`[translation:openai] model=${modelLabel} attempt=${attempt + 1}/${maxAttempts} response read timed out after ${durationMs}ms`);
          throw new Error('Translation timed out.');
        }
        log(`[translation:openai] model=${modelLabel} attempt=${attempt + 1}/${maxAttempts} invalid json response durationMs=${durationMs}`);
        if (attempt < retryDelaysMs.length) {
          await sleepWithAbort(retryDelaysMs[attempt]!, signal, timeout);
          continue;
        }
        throw new Error('Invalid OpenAI translation response.');
      }
      if (signal.aborted) throw new Error('Translation cancelled.');
      if (!data || typeof data !== 'object') throw new Error('Invalid OpenAI translation response.');
      const result = data as { status?: unknown; output?: unknown; incomplete_details?: { reason?: unknown } };
      if (result.status !== 'completed' || !Array.isArray(result.output)) {
        const status = safeToken(result.status) ?? 'unknown';
        const reason = safeToken(result.incomplete_details?.reason);
        log(`[translation:openai] model=${modelLabel} attempt=${attempt + 1}/${maxAttempts} status=${status}${reason ? ` reason=${reason}` : ''} durationMs=${Date.now() - startedAt}`);
        throw new Error('OpenAI translation did not complete.');
      }
      const texts: string[] = [];
      for (const item of result.output) {
        if (!item || typeof item !== 'object' || item.type !== 'message' || !Array.isArray(item.content)) continue;
        for (const part of item.content) {
          if (part && typeof part === 'object' && part.type === 'output_text' && typeof part.text === 'string') texts.push(part.text);
        }
      }
      if (!texts.length) {
        log(`[translation:openai] model=${modelLabel} attempt=${attempt + 1}/${maxAttempts} empty output durationMs=${Date.now() - startedAt}`);
        throw new Error('OpenAI returned no translation.');
      }
      return texts.join('\n');
    }
    throw new Error('Could not reach the OpenAI translation service.');
  };
}
