/**
 * A thread in the right pane (0.7.3), the same 380px slot Status uses:
 * beside the channel when there is room, floating otherwise. The root on
 * top (a job's card, a message, a channel question), "N replies", the
 * replies with Worker lines, decisions and the job's result, then a
 * composer with "Also send to DM" (0.7.4). Esc or × closes it; the caller puts
 * Status back if it was open and returns keyboard focus.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { X } from 'lucide-react';
import type { ThreadPage } from '@gian/shared/bot-channel';
import { useT } from '../../i18n/index.js';
import type { StatusPanelMode } from '../../presentation/status-panel.js';
import { useChannelEnv } from './channel-context.js';
import { useScopeComposer } from '../../conversations/scope-memory.js';
import { ImComposer } from '../../im-composer/ImComposer.js';
import { buildPayload, ownerSendFields } from '../../im-composer/model.js';
import { rememberSent } from '../../im-composer/sent.js';
import { layoutRows, mergeRows, readFence, rootTitle, type ThreadRow } from './channel-model.js';
import { useDocumentVisible, useThread } from './channel-store.js';
import { ChannelRowView } from './ChannelRows.js';
import { BotJobCard } from './BotJobCard.js';
import { DaySeparator, NewDivider } from './BotChannel.js';

const fill = (template: string, values: Record<string, string | number>) =>
  Object.entries(values).reduce((text, [key, value]) => text.split(`{${key}}`).join(String(value)), template);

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
  // The shared IM composer (channel and 0.7.4 threads use the same one):
  // text, images, screenshots, folded pastes and local paths.
  const composer = useScopeComposer(`bot:${env.bot.id}\u0000${rootId}`, async input => {
    const payload = buildPayload(input.text, input.parts);
    const result = await env.adapter.reply(rootId, {
      clientKey: input.clientKey,
      text: input.text,
      ...ownerSendFields(payload),
      ...(input.also ? { alsoSendToChannel: true } : {}),
    });
    rememberSent(result.entry.id, input.parts);
    onSent(mergeRows([], [result.entry]));
  });
  const adapterUpload = env.adapter.upload;
  const upload = useMemo(() => (adapterUpload
    ? async (file: File) => { const done = await adapterUpload(file); return { path: done.path, name: done.name, mime: done.mime, size: done.size ?? file.size }; }
    : null), [adapterUpload]);
  return (
    <>
      <ImComposer composer={composer} upload={upload} placeholder={t('channel.thread.placeholder')} testId="thread-composer" retryTestId="thread-retry"
                  className="bc-im-composer" inputRef={inputRef} onSent={() => inputRef.current?.focus()}
                  failedLabel={t('channel.thread.sendFailed')} sendLabel={t('channel.thread.send')} retryLabel={t('conversations.composer.retry')}
                  extra={(
                    <label className="cv-also bc-also">
                      <input type="checkbox" checked={composer.also} onChange={event => composer.edit({ also: event.target.checked })} />
                      {fill(t('channel.thread.also'), { bot: env.bot.name })}
                    </label>
                  )} />
      {page.root.kind === 'job' && page.root.closedAt !== null && (
        <div className="bc-comp-note">{t('channel.thread.closedNote')}</div>
      )}
    </>
  );
}
