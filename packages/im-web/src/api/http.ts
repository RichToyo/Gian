import type { ErrorEnvelope, SessionResponse } from './contract';

export class ApiError extends Error {
  constructor(public status: number, public code: string, public retryAfter = 0, public detail?: string, public method = 'GET') {
    super(code);
  }
}

/** The server's own sentence for an error envelope: `error.detail` when it sends one, else `error.message`. */
export function envelopeDetail(envelope: Partial<ErrorEnvelope> | null | undefined): string | undefined {
  for (const value of [envelope?.error?.detail, envelope?.error?.message]) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return undefined;
}

export const isMock = import.meta.env.DEV && (import.meta.env.VITE_MOCK === '1' || new URLSearchParams(location.search).get('mock') === '1');
let csrf = '';
let authLost: (() => void) | undefined;
export const setCsrf = (value: string) => { csrf = value; };
export const onAuthLost = (handler: () => void) => { authLost = handler; };

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const method = init.method ?? 'GET';
  const response = await fetch(`/v1/web${path}`, {
    ...init,
    credentials: 'same-origin',
    headers: {
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      ...(method !== 'GET' && csrf ? { 'X-CSRF-Token': csrf } : {}),
      ...init.headers,
    },
  });
  if (!response.ok) {
    let code = 'REQUEST_FAILED';
    let detail: string | undefined;
    try {
      const envelope = (await response.json()) as ErrorEnvelope;
      if (envelope.error?.code) code = envelope.error.code;
      detail = envelopeDetail(envelope);
    } catch { /* no envelope */ }
    if (response.status === 401 && (code === 'SESSION_EXPIRED' || code === 'SESSION_REVOKED')) authLost?.();
    throw new ApiError(response.status, code, Number(response.headers.get('Retry-After') ?? 0), detail, method.toUpperCase());
  }
  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}

export const sessionRequest = () => api<SessionResponse>('/session');

export function upload(conversationId: string, file: File, onProgress: (percent: number) => void): Promise<import('./contract').Attachment> {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open('POST', `/v1/web/conversations/${conversationId}/attachments`);
    request.withCredentials = true;
    if (csrf) request.setRequestHeader('X-CSRF-Token', csrf);
    request.upload.onprogress = event => event.lengthComputable && onProgress(Math.round(event.loaded / event.total * 100));
    request.onerror = () => reject(new ApiError(0, 'NETWORK_ERROR'));
    request.onload = () => {
      if (request.status >= 200 && request.status < 300) resolve(JSON.parse(request.responseText).attachment);
      else reject(new ApiError(request.status, 'UPLOAD_FAILED'));
    };
    const body = new FormData();
    body.append('file', file);
    request.send(body);
  });
}
