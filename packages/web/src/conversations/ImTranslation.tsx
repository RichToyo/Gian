/**
 * Translation in local IM (PRD §4.7; M1.7–M1.9), on the existing
 * translation preferences (Settings › Chat: reading and sending language).
 *
 * - Read: the hover bar's Translate shows the message's translation inline
 *   beneath it, in a subtle block with `source → target`, a shimmer while it
 *   runs, Retry on an error or a timeout, and Hide.
 * - Send: the composer's Languages toggle translates the words first; the
 *   message's primary body is the translation (what the bots receive) and
 *   the owner's words show beneath it in the same block, labelled Original.
 *   A failed or timed-out translation never sends: Retry, or Send original.
 * - Re-edit: editing a message sent translated opens the original; saving
 *   translates again and updates both.
 *
 * IM-scoped translation records are the Host's (M1.H2; today's routes take
 * session IDs): everything here goes through local IM extras `translation`.
 * Without it Translate is absent and the toggle is disabled with why.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronUp, Languages, RotateCw } from 'lucide-react';
import { DEFAULT_TRANSLATION_PREFERENCES, isTranslationConfigured, type TranslationPreferences } from '@gian/shared';
import { languageName, MarkdownText } from '@gian/chat-ui';
import { SEND_TRANSLATE_TIMEOUT_MS } from '../translation/send-timeout.js';
import { useT } from '../i18n/index.js';
import type { LocalImExtras, LocalOriginal, LocalTranslation } from './local-im-extras.js';
import type { ConversationMessage } from './shared-types.js';

/** How long a translation may take before it counts as failed (tests shorten it). */
export const IM_TRANSLATE_TIMEOUT = { ms: SEND_TRANSLATE_TIMEOUT_MS };

export class TranslateTimeout extends Error {
  constructor() { super('timeout'); this.name = 'TranslateTimeout'; }
}

/** A translation that gives up after IM_TRANSLATE_TIMEOUT. */
export function translateWithin(extras: LocalImExtras, input: Parameters<LocalImExtras['translate']>[0]): Promise<LocalTranslation> {
  const controller = new AbortController();
  return new Promise<LocalTranslation>((resolve, reject) => {
    const timer = setTimeout(() => { controller.abort(); reject(new TranslateTimeout()); }, IM_TRANSLATE_TIMEOUT.ms);
    extras.translate(input, controller.signal).then(
      value => { clearTimeout(timer); resolve(value); },
      error => { clearTimeout(timer); reject(error); },
    );
  });
}

export interface Reading { status: 'loading' | 'done' | 'failed'; text?: string; from?: string; to: string; error?: string; timedOut?: boolean; hidden: boolean }
export interface SendFailure { error: string; timedOut: boolean }

export interface ImTranslation {
  available: boolean;
  /** Why it is off (no Host route, or Settings › Chat not set up). */
  reason: string | null;
  preferences: TranslationPreferences;
  readings: ReadonlyMap<string, Reading>;
  originals: ReadonlyMap<string, LocalOriginal>;
  /** Translate (or show / hide) a message's reading translation. */
  toggleRead(message: ConversationMessage, text: string): void;
  retryRead(message: ConversationMessage, text: string): void;
  hideRead(entryId: string): void;
  sendOn: boolean;
  setSendOn(on: boolean): void;
  /** The words to send: translated when the toggle is on (throws on failure, recorded in `sendFailure`). */
  prepare(text: string, scope: string): Promise<{ text: string; original: Omit<LocalOriginal, 'entryId'> | null }>;
  /** Keeps the original of a message sent translated. */
  record(entryId: string, original: Omit<LocalOriginal, 'entryId'>): void;
  sendFailure: ReadonlyMap<string, SendFailure>;
  /** The next send from this scope goes out untranslated (Send original). */
  skipOnce(scope: string): void;
}

export function useImTranslation({ extras, channelId, preferences, enabled }: {
  extras: LocalImExtras; channelId: string; preferences: TranslationPreferences | null | undefined; enabled: boolean;
}): ImTranslation {
  const t = useT();
  const prefs = preferences ?? DEFAULT_TRANSLATION_PREFERENCES;
  const served = enabled && extras.supports('translation');
  const configured = isTranslationConfigured(prefs);
  const available = served && configured;
  const reason = !enabled ? null : !served ? t('im.translate.gated') : !configured ? t('im.translate.setup') : null;
  const [readings, setReadings] = useState<ReadonlyMap<string, Reading>>(() => new Map());
  const [originals, setOriginals] = useState<ReadonlyMap<string, LocalOriginal>>(() => new Map());
  const [sendOn, showSendOn] = useState(false);
  const [sendFailure, setSendFailure] = useState<ReadonlyMap<string, SendFailure>>(() => new Map());
  const toggleVersion = useRef(0);
  const setSendOn = useCallback((enabled: boolean) => {
    ++toggleVersion.current;
    showSendOn(enabled);
    void extras.setTranslation?.(channelId, enabled).catch(error => console.warn('Could not persist IM translation', error));
  }, [extras, channelId]);

  const [skips] = useState(() => new Set<string>());

  useEffect(() => {
    if (!served) return;
    const controller = new AbortController();
    const version = ++toggleVersion.current;
    showSendOn(false);
    void extras.translationState?.(channelId, controller.signal).then(state => {
      if (!controller.signal.aborted && version === toggleVersion.current) showSendOn(state.enabled === true);
    }, () => undefined);
    void extras.originals(channelId, controller.signal).then(list => {
      if (!controller.signal.aborted) setOriginals(new Map(list.map(item => [item.entryId, item])));
    }, () => undefined);
    return () => controller.abort();
  }, [extras, channelId, served]);

  const put = useCallback((entryId: string, next: Reading) => setReadings(current => new Map(current).set(entryId, next)), []);
  const runRead = useCallback((message: ConversationMessage, text: string) => {
    const to = prefs.reading_language;
    put(message.id, { status: 'loading', to, hidden: false });
    translateWithin(extras, { channelId, entryId: message.id, text, purpose: 'read', to }).then(
      value => put(message.id, { status: 'done', text: value.text, from: value.from, to: value.to, hidden: false }),
      (error: unknown) => put(message.id, { status: 'failed', to, hidden: false, timedOut: error instanceof TranslateTimeout,
        error: error instanceof TranslateTimeout ? t('im.translate.timedOut') : error instanceof Error ? error.message : String(error) }),
    );
  }, [extras, channelId, prefs.reading_language, put, t]);

  const toggleRead = useCallback((message: ConversationMessage, text: string) => {
    const shown = readings.get(message.id);
    if (shown && shown.status !== 'failed') { put(message.id, { ...shown, hidden: !shown.hidden }); return; }
    runRead(message, text);
  }, [readings, put, runRead]);

  const prepare = useCallback(async (text: string, scope: string) => {
    if (!available || !sendOn || skips.delete(scope)) {
      setSendFailure(current => { if (!current.has(scope)) return current; const next = new Map(current); next.delete(scope); return next; });
      return { text, original: null };
    }
    try {
      const value = await translateWithin(extras, { channelId, text, purpose: 'send', to: prefs.sending_language });
      setSendFailure(current => { const next = new Map(current); next.delete(scope); return next; });
      return { text: value.text, original: { original: text, from: value.from, to: value.to } };
    } catch (error) {
      const timedOut = error instanceof TranslateTimeout;
      setSendFailure(current => new Map(current).set(scope, { timedOut,
        error: timedOut ? t('im.translate.timedOut') : error instanceof Error ? error.message : String(error) }));
      throw error;
    }
  }, [available, sendOn, skips, extras, channelId, prefs.sending_language, t]);

  const record = useCallback((entryId: string, original: Omit<LocalOriginal, 'entryId'>) => {
    const full = { entryId, ...original };
    setOriginals(current => new Map(current).set(entryId, full));
    void extras.recordOriginal(channelId, full).catch(() => undefined);
  }, [extras, channelId]);

  return useMemo(() => ({
    available, reason, preferences: prefs, readings, originals, toggleRead,
    retryRead: runRead, hideRead: (entryId: string) => setReadings(current => {
      const shown = current.get(entryId);
      return shown ? new Map(current).set(entryId, { ...shown, hidden: true }) : current;
    }),
    sendOn: available && sendOn, setSendOn, prepare, record, sendFailure,
    skipOnce: (scope: string) => { skips.add(scope); },
  }), [available, reason, prefs, readings, originals, toggleRead, runRead, sendOn, setSendOn, prepare, record, sendFailure, skips]);
}

/** The inline block under a message: a reading translation, or a translated send's Original. */
export function TranslationBlock({ kind, from, to, text, status = 'done', error, onRetry, onHide, testId }: {
  kind: 'read' | 'original'; from?: string; to: string; text?: string; status?: Reading['status']; error?: string;
  onRetry?: () => void; onHide?: () => void; testId: string;
}) {
  const t = useT();
  const pair = from ? `${languageName(from)} → ${languageName(to)}` : `→ ${languageName(to)}`;
  return (
    <div className="cv-tr" data-kind={kind} data-status={status} data-testid={testId} role={status === 'failed' ? 'alert' : undefined}>
      <div className="cv-tr-hd">
        <Languages aria-hidden />
        <span className="cv-tr-pair">{kind === 'original' ? `${t('im.translate.original')} · ${pair}` : pair}</span>
        <span className="cv-tr-fill" />
        {onHide && status !== 'loading' && (
          <button type="button" className="cv-tr-btn" onClick={onHide} data-testid={`${testId}-hide`} aria-label={t('im.translate.hide')} title={t('im.translate.hide')}>
            <ChevronUp aria-hidden />
          </button>
        )}
      </div>
      {status === 'loading' && <div className="cv-tr-shimmer" aria-label={t('im.translate.loading')} role="status"><i /><i /></div>}
      {status === 'done' && text !== undefined && <div className="cv-tr-text msg-text md"><MarkdownText>{text}</MarkdownText></div>}
      {status === 'failed' && (
        <div className="cv-tr-fail">
          {error}
          {onRetry && (
            <button type="button" className="cv-retry" onClick={onRetry} data-testid={`${testId}-retry`}>
              <RotateCw aria-hidden />{t('im.translate.retry')}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** The composer's Languages toggle (soft tinted pill when on). */
export function SendTranslateToggle({ translation, testId }: { translation: ImTranslation; testId: string }) {
  const t = useT();
  const label = translation.available
    ? `${t('im.translate.send')} · ${languageName(translation.preferences.sending_language)}`
    : translation.reason ?? t('im.translate.send');
  return (
    <button type="button" className="imc-tool cv-tr-toggle" data-testid={`${testId}-translate`} aria-pressed={translation.sendOn}
            disabled={!translation.available} aria-label={t('im.translate.send')} title={label}
            onClick={() => translation.setSendOn(!translation.sendOn)}>
      <Languages aria-hidden />
    </button>
  );
}

/** The hover bar's Translate (read). */
export function ReadTranslateAction({ onTranslate, testId, active }: { onTranslate: () => void; testId: string; active: boolean }) {
  const t = useT();
  return (
    <button type="button" aria-label={t('im.translate.read')} title={t('im.translate.read')} aria-pressed={active} data-testid={testId} onClick={onTranslate}>
      <Languages aria-hidden />
    </button>
  );
}
