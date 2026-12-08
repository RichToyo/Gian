/**
 * A thread in the right pane (0.7.3), the same 380px slot Status uses:
 * beside the channel when there is room, floating otherwise. The root on
 * top (a job's card, a message, a channel question), "N replies", the
 * replies with Worker lines, decisions and the job's result, then a
 * composer with "Also send to <bot>". Esc or × closes it; the caller puts
 * Status back if it was open and returns keyboard focus.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowUp, Plus, X } from 'lucide-react';
import type { ThreadPage } from '@gian/shared/bot-channel';
import { useT } from '../../i18n/index.js';
import type { StatusPanelMode } from '../../presentation/status-panel.js';
import { useChannelEnv } from './channel-context.js';
import type { UploadedFile } from './channel-adapter.js';
import { layoutRows, mergeRows, readFence, rootTitle, type ThreadRow } from './channel-model.js';
import { useDocumentVisible, useThread } from './channel-store.js';
import { ChannelRowView } from './ChannelRows.js';
import { BotJobCard } from './BotJobCard.js';
import { DaySeparator, NewDivider } from './BotChannel.js';

const fill = (template: string, values: Record<string, string | number>) =>
  Object.entries(values).reduce((text, [key, value]) => text.split(`{${key}}`).join(String(value)), template);

/** Thread drafts by root, kept while the app runs (closing a thread keeps
 *  what was typed in it). */
const drafts = new Map<string, { text: string; also: boolean }>();

export function BotThreadPane({ rootId, focusEntryId, keepFocus = false, mode, now, onClose }: {
  rootId: string;
  focusEntryId?: string;
  /** Opened by conversation Find: show the entry, leave focus in Find. */
  keepFocus?: boolean;
  mode: StatusPanelMode;
  now: number;
  onClose: () => void;
}) {
  const t = useT();
  const env = useChannelEnv();
  const visible = useDocumentVisible();
  const thread = useThread(env.adapter, rootId, focusEntryId);
  const page = thread.page;
  const ref = useRef<HTMLElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const [flash, setFlash] = useState<string | null>(focusEntryId ?? null);
  const close = useRef(onClose);
  close.current = onClose;

  // Esc closes the thread (not while the image viewer or a picker is up).
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (document.querySelector('.img-lightbox, [role="menu"], [role="alertdialog"]')) return;
      event.preventDefault();
      close.current();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  // Floating, a click outside the pane closes it like the Status overlay.
  useEffect(() => {
    if (mode !== 'overlay') return;
    const onDown = (event: PointerEvent) => {
      const target = event.target as Element | null;
      if (!target || ref.current?.contains(target)) return;
      if (target.closest?.('[role="dialog"], [role="menu"], .img-lightbox, .bc-threadlink, .bc-job, .bc-tb, [data-status-for], .conv-find')) return;
      close.current();
    };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [mode]);

  // Once loaded: show the asked-for entry (and focus its first control),
  // else the first new reply, else the newest; then acknowledge what shows.
  const shownFor = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (!page || shownFor.current === `${rootId}:${focusEntryId ?? ''}`) return;
    shownFor.current = `${rootId}:${focusEntryId ?? ''}`;
    const scroller = scrollRef.current;
    if (!scroller) return;
    const target = focusEntryId ? scroller.querySelector<HTMLElement>(`[data-entry-id="${CSS.escape(focusEntryId)}"]`) : null;
    const divider = scroller.querySelector<HTMLElement>('.bc-newdiv');
    if (target) {
      target.scrollIntoView({ block: 'center' });
      setFlash(focusEntryId!);
      if (!keepFocus) target.querySelector<HTMLElement>('button, input, a[href]')?.focus({ preventScroll: true });
    } else {
      // The root stays in view when the first new reply fits under it.
      if (divider && divider.offsetTop > scroller.clientHeight - 120) scroller.scrollTop = divider.offsetTop - 80;
      if (!keepFocus) composerRef.current?.focus({ preventScroll: true });
    }
  }, [page, rootId, focusEntryId, keepFocus]);

  useEffect(() => {
    if (!page || env.readOnly) return;
    const through = readFence(page.items, page.deliveredThrough);
    if (through <= page.readThrough || !visible) return;
    env.adapter.read(rootId, { epoch: page.epoch, throughSeq: through, deliveredThrough: page.deliveredThrough })
      .catch(() => undefined);
  }, [page, rootId, env.adapter, env.readOnly, visible]);

  const layout = useMemo(() => page ? layoutRows(page.items, {
    readThrough: thread.enteredReadThrough ?? page.readThrough,
    newDivider: thread.enteredReadThrough !== null,
    leadingDay: false,
  }) : [], [page, thread.enteredReadThrough]);
  const title = page ? rootTitle(page.root, env.bot.name) : '';
  const replies = page?.root.summary.replyCount ?? 0;

  return (
    <aside
      ref={ref}
      className="status-panel bc-thread"
      data-mode={mode}
      data-testid="thread-pane"
      aria-label={fill(t('channel.thread.label'), { title })}
    >
      <header className="sp-head bc-th-head">
        <h2>{t('channel.thread.title')}</h2>
        <span className="sub" title={title}>{title}</span>
        <button type="button" className="sp-icon" data-testid="thread-close" title={t('channel.thread.close')}
                aria-label={t('channel.thread.close')} onClick={onClose}>
          <X aria-hidden />
        </button>
      </header>
      <div className="sp-scroll bc-th-scroll" ref={scrollRef} data-find-scroller="">
        {!page ? (
          thread.error
            ? <div className="bc-error" role="alert"><span>{t('channel.thread.failed')}</span>
                <button type="button" className="btn xs secondary" onClick={thread.reload}>{t('channel.retry')}</button></div>
            : <div className="bc-loading">{t('channel.loading')}</div>
        ) : (
          <>
            <div className="bc-th-root">
              {page.root.kind === 'job'
                ? <BotJobCard card={page.root} inThread now={now} />
                : <ChannelRowView row={page.root} continued={false} inThread />}
            </div>
            <div className="bc-th-count">
              {replies === 0 ? t('channel.thread.none')
                : fill(t(replies === 1 ? 'channel.replies.one' : 'channel.replies.many'), { n: replies })}
            </div>
            <div className="bc-th-list">
              {layout.map(item => item.type === 'day' ? <DaySeparator key={item.key} at={item.at} now={now} />
                : item.type === 'new' ? <NewDivider key={item.key} />
                  : <ChannelRowView key={item.key} row={item.row} continued={item.continued} inThread flash={flash === item.row.id} />)}
            </div>
          </>
        )}
      </div>
      {!env.readOnly && page && (
        <ThreadComposer rootId={rootId} page={page} inputRef={composerRef}
                        onSent={rows => thread.patch(rows)} />
      )}
    </aside>
  );
}

function ThreadComposer({ rootId, page, inputRef, onSent }: {
  rootId: string;
  page: ThreadPage;
  inputRef: React.RefObject<HTMLTextAreaElement | null>;
  onSent: (rows: ThreadRow[]) => void;
}) {
  const t = useT();
  const env = useChannelEnv();
  const saved = drafts.get(rootId);
  const [text, setText] = useState(saved?.text ?? '');
  const [also, setAlso] = useState(saved?.also ?? false);
  const [files, setFiles] = useState<UploadedFile[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const next = drafts.get(rootId);
    setText(next?.text ?? '');
    setAlso(next?.also ?? false);
    setFiles([]);
    setError(null);
  }, [rootId]);
  const remember = (next: { text: string; also: boolean }) => {
    if (next.text || next.also) drafts.set(rootId, next); else drafts.delete(rootId);
  };
  const autosize = useCallback((element: HTMLTextAreaElement | null) => {
    if (!element) return;
    element.style.height = 'auto';
    element.style.height = `${Math.min(element.scrollHeight, 160)}px`;
  }, []);
  useLayoutEffect(() => autosize(inputRef.current), [text, autosize, inputRef]);

  const send = async () => {
    if (busy || (!text.trim() && files.length === 0)) return;
    setBusy(true);
    setError(null);
    try {
      const result = await env.adapter.reply(rootId, {
        clientKey: crypto.randomUUID(),
        text,
        ...(files.length ? { items: files.map(file => ({
          type: file.mime.startsWith('image/') ? 'localImage' as const : 'localFile' as const,
          path: file.path, name: file.name, mime: file.mime, ...(file.size !== undefined ? { size: file.size } : {}),
        })) } : {}),
        ...(also ? { alsoSendToChannel: true } : {}),
      });
      onSent(mergeRows([], [result.entry]));
      setText('');
      setFiles([]);
      drafts.delete(rootId);
      setAlso(false);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : t('channel.thread.sendFailed'));
    } finally {
      setBusy(false);
      inputRef.current?.focus();
    }
  };
  const attach = async (list: FileList | null) => {
    if (!list || !env.adapter.upload) return;
    try {
      const uploaded = await Promise.all([...list].map(file => env.adapter.upload!(file)));
      setFiles(previous => [...previous, ...uploaded]);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : t('channel.thread.uploadFailed'));
    }
  };
  return (
    <form className="bc-comp" data-testid="thread-composer" onSubmit={event => { event.preventDefault(); void send(); }}>
      {files.length > 0 && (
        <div className="bc-comp-atts">
          {files.map(file => (
            <span key={file.path} className="bc-comp-att" title={file.name}
                  style={file.previewUrl ? { backgroundImage: `url(${file.previewUrl})` } : undefined}>
              {!file.previewUrl && <span>{file.name}</span>}
              <button type="button" aria-label={fill(t('channel.thread.removeFile'), { name: file.name })}
                      onClick={() => setFiles(previous => previous.filter(entry => entry.path !== file.path))}>
                <X aria-hidden />
              </button>
            </span>
          ))}
        </div>
      )}
      <textarea
        ref={inputRef}
        className="bc-comp-in"
        rows={1}
        value={text}
        placeholder={t('channel.thread.placeholder')}
        aria-label={t('channel.thread.placeholder')}
        onChange={event => { setText(event.target.value); remember({ text: event.target.value, also }); }}
        onKeyDown={event => {
          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault();
            void send();
          }
        }}
      />
      <div className="bc-comp-bar">
        <label className="bc-also">
          <input type="checkbox" checked={also} onChange={event => { setAlso(event.target.checked); remember({ text, also: event.target.checked }); }} />
          {fill(t('channel.thread.also'), { bot: env.bot.name })}
        </label>
        <span className="grow" />
        {env.adapter.upload && (
          <>
            <input ref={fileRef} type="file" multiple hidden
                   onChange={event => { void attach(event.target.files); event.target.value = ''; }} />
            <button type="button" className="bc-comp-btn" aria-label={t('channel.thread.attach')} title={t('channel.thread.attach')}
                    onClick={() => fileRef.current?.click()}>
              <Plus aria-hidden />
            </button>
          </>
        )}
        <button type="submit" className="bc-send" aria-label={t('channel.thread.send')} title={t('channel.thread.send')}
                disabled={busy || (!text.trim() && files.length === 0)}>
          <ArrowUp aria-hidden />
        </button>
      </div>
      {error && <div className="bc-fail" role="alert">{error}</div>}
      {page.root.kind === 'job' && page.root.closedAt !== null && (
        <div className="bc-comp-note">{t('channel.thread.closedNote')}</div>
      )}
    </form>
  );
}
