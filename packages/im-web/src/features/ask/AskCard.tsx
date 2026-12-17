import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import type { Ask, AnswerAskRequest } from '../../api/contract';
import { ApiError } from '../../api/http';
import './AskCard.css';

export interface AskCardProps {
  ask: Ask;
  onAnswer: (request: AnswerAskRequest) => Promise<void>;
  serverTimeOffsetMs?: number;
  canAnswer?: boolean;
  onResolved?: (ask: Ask) => void;
}

type SubmissionPhase = 'idle' | 'submitting' | 'failed';

const answerIds = new Map<string, string>();
const storageKey = (askId: string) => `gian.ask.answer_id.${askId}`;

function createAnswerId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') crypto.getRandomValues(bytes);
  else for (let index = 0; index < bytes.length; index += 1) bytes[index] = Math.floor(Math.random() * 256);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function answerIdFor(askId: string): string {
  const cached = answerIds.get(askId);
  if (cached) return cached;
  let stored: string | null = null;
  try { stored = sessionStorage.getItem(storageKey(askId)); } catch { /* storage may be unavailable */ }
  const answerId = stored || createAnswerId();
  answerIds.set(askId, answerId);
  try { sessionStorage.setItem(storageKey(askId), answerId); } catch { /* memory remains authoritative */ }
  return answerId;
}

function attachedAsk(error: unknown): Ask | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const candidate = error as { ask?: unknown; details?: { ask?: unknown } };
  const value = candidate.ask ?? candidate.details?.ask;
  if (!value || typeof value !== 'object') return undefined;
  const ask = value as Partial<Ask>;
  return typeof ask.id === 'string' && typeof ask.status === 'string' ? ask as Ask : undefined;
}

function errorDetails(error: unknown): { status: number; code: string } {
  if (error instanceof ApiError) return { status: error.status, code: error.code };
  const candidate = error as { status?: unknown; code?: unknown };
  return {
    status: typeof candidate?.status === 'number' ? candidate.status : 0,
    code: typeof candidate?.code === 'string' ? candidate.code : '',
  };
}

function Spinner() {
  return <svg className="ask-spinner" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6" /></svg>;
}

export function AskCard({ ask, onAnswer, serverTimeOffsetMs = 0, canAnswer = true, onResolved }: AskCardProps) {
  const [currentAsk, setCurrentAsk] = useState(ask);
  const [phase, setPhase] = useState<SubmissionPhase>('idle');
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const [forbidden, setForbidden] = useState(false);
  const [locallyExpired, setLocallyExpired] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const lockRef = useRef(false);
  const retryRef = useRef<{ optionId: string; text?: string } | null>(null);
  const serverVersionRef = useRef(0);

  useEffect(() => {
    serverVersionRef.current += 1;
    setCurrentAsk(ask);
    setPhase('idle');
    setError('');
    setForbidden(false);
    setLocallyExpired(false);
    retryRef.current = null;
    lockRef.current = false;
  }, [ask.id, ask.status, ask.selected_option_id, ask.answer_text, ask.answered_by, ask.answered_at]);

  useEffect(() => {
    if (currentAsk.status !== 'pending' || !currentAsk.expires_at) return;
    const update = () => {
      const time = Date.now();
      setNow(time);
      if (Date.parse(currentAsk.expires_at) - (time + serverTimeOffsetMs) <= 0) setLocallyExpired(true);
    };
    update();
    const timer = window.setInterval(update, 1000);
    return () => window.clearInterval(timer);
  }, [currentAsk.expires_at, currentAsk.status, serverTimeOffsetMs]);

  const submit = async (optionId: string, answerText?: string) => {
    if (lockRef.current || currentAsk.status !== 'pending' || locallyExpired || !canAnswer || forbidden) return;
    if (currentAsk.required_text && !answerText?.trim()) {
      setError('A text answer is required before choosing an option.');
      return;
    }
    lockRef.current = true;
    setPhase('submitting');
    setError('');
    const normalizedText = answerText?.trim() || undefined;
    retryRef.current = { optionId, text: normalizedText };
    const submittedAsk: Ask = {
      ...currentAsk,
      selected_option_id: optionId,
      answer_text: normalizedText ?? null,
    };
    setCurrentAsk(submittedAsk);
    const submissionVersion = serverVersionRef.current;
    try {
      await onAnswer({ answer_id: answerIdFor(currentAsk.id), option_id: optionId, ...(normalizedText ? { text: normalizedText } : {}) });
      if (submissionVersion !== serverVersionRef.current) return;
      const resolved = { ...submittedAsk, status: 'awaiting_device' as const };
      setCurrentAsk(resolved);
      setPhase('idle');
      onResolved?.(resolved);
    } catch (caught) {
      if (submissionVersion !== serverVersionRef.current) return;
      const details = errorDetails(caught);
      if (details.status === 409 || details.code === 'ALREADY_ANSWERED') {
        const serverAsk = attachedAsk(caught);
        const resolved: Ask = serverAsk ?? { ...submittedAsk, status: 'answered_elsewhere' };
        setCurrentAsk(resolved);
        setPhase('idle');
        setError('');
        onResolved?.(resolved);
      } else if (details.status === 403) {
        setPhase('failed');
        setForbidden(true);
        setError('Only the assigned owner can answer this request.');
      } else {
        setPhase('failed');
        setError('Unable to submit your answer. Please try again.');
      }
      lockRef.current = false;
    }
  };

  const pointerSubmit = (event: PointerEvent<HTMLButtonElement>, optionId: string) => {
    if (event.button > 0) return;
    event.preventDefault();
    void submit(optionId, text);
  };

  const keyboardSubmit = (event: KeyboardEvent<HTMLButtonElement>, optionId: string) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    void submit(optionId, text);
  };

  const expired = locallyExpired && currentAsk.status === 'pending';
  const status = expired ? 'expired' : currentAsk.status;
  const submitting = phase === 'submitting';
  const interactive = status === 'pending' && phase !== 'submitting' && canAnswer && !forbidden;
  const selectedOption = currentAsk.options.find(option => option.id === currentAsk.selected_option_id);
  const remainingSeconds = Math.max(0, Math.ceil((Date.parse(currentAsk.expires_at) - (now + serverTimeOffsetMs)) / 1000));
  const statusText = status === 'pending' ? 'Needs your decision'
    : status === 'awaiting_device' ? 'Recorded - waiting for device confirmation'
      : status === 'answered' ? 'Answered'
        : status === 'answered_elsewhere' ? 'Answered on another device/tab'
          : status === 'expired' ? 'Expired'
            : 'Cancelled';

  return <section className={`ask-card ask-status-${status}`} aria-label="Decision request" aria-busy={submitting}>
    <header className="ask-card-header">
      <strong>{submitting ? 'Submitting your answer' : statusText}</strong>
      <span className={`ask-status-pill ask-pill-${status}`}>{status === 'awaiting_device' ? 'Pending confirmation' : statusText}</span>
    </header>
    <div className="ask-card-body">
      <p className="ask-question">{currentAsk.question}</p>
      {currentAsk.description && <p className="ask-description">{currentAsk.description}</p>}
      <div className="ask-live-status" aria-live="polite" aria-atomic="true">
        {status === 'pending' && currentAsk.expires_at && <span className={remainingSeconds < 120 ? 'ask-expiry ask-expiry-urgent' : 'ask-expiry'}>Expires in {Math.floor(remainingSeconds / 60)}m {remainingSeconds % 60}s</span>}
        {status === 'awaiting_device' && <span>Recorded - waiting for device confirmation{selectedOption ? `: ${selectedOption.label}` : ''}</span>}
        {status === 'answered_elsewhere' && <span>This request has a final answer from another device or tab.</span>}
        {status === 'expired' && <span>No decision was submitted before the deadline.</span>}
        {status === 'cancelled' && <span>This request was withdrawn.</span>}
      </div>
      {(status === 'answered' || status === 'answered_elsewhere' || status === 'awaiting_device') && (selectedOption || currentAsk.answer_text) && <div className="ask-answer-summary">
        {selectedOption && <span className="ask-selected-chip">{selectedOption.label}</span>}
        {currentAsk.answer_text && <span>{currentAsk.answer_text}</span>}
      </div>}
      {status === 'pending' && <>
        {currentAsk.allow_text && <label className="ask-text-label">{currentAsk.required_text ? 'Answer text (required)' : 'Optional note'}
          <textarea value={text} onChange={event => setText(event.target.value)} disabled={!interactive} rows={2} placeholder={currentAsk.required_text ? 'Enter your answer' : 'Add context to your answer'} />
        </label>}
        <div className="ask-options">
          {currentAsk.options.map(option => <button key={option.id} type="button" className={`ask-option ask-option-${option.style ?? 'default'} ${currentAsk.selected_option_id === option.id ? 'ask-option-selected' : ''}`} disabled={!interactive} onPointerDown={event => pointerSubmit(event, option.id)} onKeyDown={event => keyboardSubmit(event, option.id)} onClick={() => { if (phase !== 'submitting') void submit(option.id, text); }}>
            {submitting && currentAsk.selected_option_id === option.id && <Spinner />}{option.label}
          </button>)}
        </div>
      </>}
      {!canAnswer && status === 'pending' && <div className="ask-error" role="alert">Only the assigned owner can answer this request.</div>}
      {error && <div className="ask-error" role="alert"><span>{error}</span>{phase === 'failed' && !forbidden && retryRef.current && <button type="button" className="ask-retry" onClick={() => { const retry = retryRef.current; if (retry) void submit(retry.optionId, retry.text); }}>Retry</button>}</div>}
    </div>
    <footer className="ask-source">From {currentAsk.source_member_id}{currentAsk.source_host_label ? ` - ${currentAsk.source_host_label}` : ''}</footer>
  </section>;
}
