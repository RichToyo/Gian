/**
 * The bot channel's controller (0.7.3): one per conversation view. It owns
 * the channel window, the transient thread selection in the shared right
 * pane, focus requests from Status (Needs you › Go, a job's Thread), the
 * owner's channel posts on their way and this client's reaction changes.
 *
 * The thread selection is transient and per view: opening a thread
 * remembers whether Status showed; closing it (Esc, ×) puts Status back
 * and returns keyboard focus; another conversation discards it.
 */
import type { ComposerSendFields } from '../../im-composer/model.js';
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type { ChannelFocus, ChannelReaction } from '@gian/shared/bot-channel';
import type { StatusPanelControl } from '../../presentation/status-panel.js';
import type { TranscriptItem } from '../../types.js';
import type { BotChannelAdapter } from './channel-adapter.js';
import { useTurnActivity } from './channel-activity.js';
import type { ChannelBot, ChannelEnvironment, OpenThreadRequest } from './channel-context.js';
import { readFence } from './channel-model.js';
import { useDocumentVisible, useChannel, type ChannelState } from './channel-store.js';
import type { LocalSend } from './BotChannel.js';
import { writeClipboardText } from '../../conversations/MessageCopyButton.js';

export interface ThreadSelection {
  rootId: string;
  focusEntryId?: string;
  /** Opened by Find: show the entry, leave keyboard focus where it is. */
  keepFocus?: boolean;
  previousStatusShown: boolean;
  returnFocus: HTMLElement | null;
  nonce: number;
}

export interface BotChannelController {
  env: ChannelEnvironment | null;
  channel: ChannelState;
  thread: ThreadSelection | null;
  closeThread: () => void;
  /** Status › Needs you › Go, or a job row's Thread. */
  focus: (focus: ChannelFocus) => void;
  flashId: string | null;
  pending: LocalSend[];
  /** The owner's post: its client key (a retry reuses it) and the composer's chips. */
  send: (text: string, key?: string, fields?: ComposerSendFields) => Promise<void>;
  retryPending: (send: LocalSend) => void;
  /** The Status pill: selects Status in the pane (closing a thread). */
  toggleStatus: () => void;
  /** Conversation Find: brings a match's row into view (loading the
   *  channel around it, or opening its thread at it). */
  locate: (request: { turnId?: string; messageId?: string }) => Promise<boolean>;
}

export function useBotChannel(input: {
  adapter: BotChannelAdapter | null;
  bot: ChannelBot | null;
  statusPanel: Pick<StatusPanelControl, 'shown' | 'show' | 'toggle' | 'dismiss' | 'mode'>;
  scrollRef: RefObject<HTMLElement | null>;
  renderApproval?: ChannelEnvironment['renderApproval'];
  openWorker?: (sessionId: string) => void;
  copy?: (text: string) => void;
  readOnly?: boolean;
  now?: number;
  /** The thread shows in Panel 2: Status stays where it is when a thread opens or closes. */
  threadApart?: boolean;
  /** The bot conversation's loaded transcript (each turn's tool history). */
  transcript?: readonly TranscriptItem[];
}): BotChannelController {
  const { adapter, bot, statusPanel, scrollRef } = input;
  const visible = useDocumentVisible();
  const channel = useChannel(adapter);
  const [thread, setThread] = useState<ThreadSelection | null>(null);
  const [reactions, setReactionsState] = useState<Record<string, ChannelReaction[]>>({});
  const [flashId, setFlashId] = useState<string | null>(null);
  const [pending, setPending] = useState<LocalSend[]>([]);
  const nonce = useRef(0);
  const activity = useTurnActivity(adapter, input.transcript);
  const findTexts = useMemo(() => new Map<string, string>(), [adapter]);
  const statusRef = useRef(statusPanel);
  statusRef.current = statusPanel;
  const apart = useRef(input.threadApart === true);
  apart.current = input.threadApart === true;

  // Another conversation: nothing transient follows.
  useEffect(() => {
    setThread(null);
    setReactionsState({});
    setPending([]);
    setFlashId(null);
  }, [adapter]);

  // A read refreshes reactions from the Host; local overrides end there.
  useEffect(() => { setReactionsState({}); }, [channel.page?.revision]);

  // Acknowledge the channel once it shows (fenced by the Host's delivered
  // seq; a background tab acknowledges nothing).
  useEffect(() => {
    const page = channel.page;
    if (!adapter || !page || input.readOnly) return;
    const through = readFence(page.items.filter(row => row.destination.scope === 'channel'), page.deliveredThrough);
    if (through <= page.readThrough || !visible) return;
    adapter.read('channel', { epoch: page.epoch, throughSeq: through, deliveredThrough: page.deliveredThrough }).catch(() => undefined);
  }, [adapter, channel.page, input.readOnly, visible]);

  const openThread = useCallback((request: OpenThreadRequest) => {
    nonce.current += 1;
    const id = nonce.current;
    setThread(previous => ({
      rootId: request.rootId,
      ...(request.focusEntryId ? { focusEntryId: request.focusEntryId } : {}),
      ...(request.keepFocus ? { keepFocus: true } : {}),
      previousStatusShown: previous ? previous.previousStatusShown : statusRef.current.shown,
      returnFocus: request.returnFocus ?? previous?.returnFocus ?? null,
      nonce: id,
    }));
  }, []);

  const threadRef = useRef(thread);
  threadRef.current = thread;
  const closeThread = useCallback(() => {
    const previous = threadRef.current;
    if (!previous) return;
    setThread(null);
    if (!apart.current && previous.previousStatusShown && !statusRef.current.shown) statusRef.current.show();
    const back = previous.returnFocus;
    requestAnimationFrame(() => { if (back?.isConnected) back.focus(); });
  }, []);

  const toggleStatus = useCallback(() => {
    if (thread && !apart.current) {
      setThread(null);
      if (!statusRef.current.shown) statusRef.current.show();
      return;
    }
    statusRef.current.toggle();
  }, [thread]);

  const flash = useCallback((id: string) => {
    setFlashId(null);
    requestAnimationFrame(() => setFlashId(id));
    window.setTimeout(() => setFlashId(current => (current === id ? null : current)), 1800);
  }, []);

  const reveal = useCallback(async (entryId: string, control: (row: HTMLElement) => HTMLElement | null) => {
    await channel.loadAround(entryId);
    // Wait a frame for the row to mount after a page swap.
    requestAnimationFrame(() => {
      const scroller = scrollRef.current;
      const row = scroller?.querySelector<HTMLElement>(`[data-entry-id="${CSS.escape(entryId)}"]`);
      if (!row) return;
      row.scrollIntoView({ block: 'center', behavior: 'smooth' });
      flash(entryId);
      (control(row) ?? row.querySelector<HTMLElement>('button'))?.focus({ preventScroll: true });
    });
  }, [channel, flash, scrollRef]);

  const focus = useCallback((target: ChannelFocus) => {
    if (target.kind === 'job') {
      openThread({ rootId: target.rootId, returnFocus: document.activeElement as HTMLElement | null });
      return;
    }
    if (statusRef.current.mode === 'overlay') statusRef.current.dismiss();
    switch (target.kind) {
      case 'channel_question':
        void reveal(target.entryId, row => row.querySelector('.bc-ask .opts button, .bc-ask button'));
        return;
      case 'job_question':
        void reveal(target.rootId, row => row.querySelector('.bc-jf .q'));
        return;
      case 'message_question':
        void reveal(target.rootId, row => row.querySelector('.bc-qchip, .bc-threadlink'));
    }
  }, [openThread, reveal]);

  const send = useCallback(async (text: string, key: string = crypto.randomUUID(), fields?: ComposerSendFields) => {
    if (!adapter) return;
    const at = Date.now();
    setPending(previous => [...previous.filter(entry => entry.key !== key), { key, text, at, state: 'sending', ...(fields ? { fields } : {}) }]);
    try {
      await adapter.send(text, key, fields);
      channel.reload();
      setPending(previous => previous.filter(entry => entry.key !== key));
    } catch (error) {
      setPending(previous => previous.map(entry => entry.key === key
        ? { ...entry, state: 'failed', error: error instanceof Error ? error.message : String(error) } : entry));
    }
  }, [adapter, channel]);

  const locate = useCallback(async (request: { turnId?: string; messageId?: string }) => {
    if (!adapter || !request.turnId || !request.messageId) return false;
    const found = await adapter.locate(request.turnId, request.messageId).catch(() => null);
    if (!found) return false;
    if (found.rootId) {
      if (statusRef.current.mode === 'overlay' && statusRef.current.shown) statusRef.current.dismiss();
      openThread({ rootId: found.rootId, focusEntryId: found.entryId, keepFocus: true });
      return true;
    }
    return channel.loadAround(found.entryId);
  }, [adapter, channel, openThread]);

  const renderApproval = input.renderApproval;
  const env = useMemo<ChannelEnvironment | null>(() => (adapter && bot ? {
    adapter,
    bot,
    viewerActorId: channel.page?.viewerActorId ?? '',
    activeRootId: thread?.rootId ?? null,
    openThread,
    ...(renderApproval ? { renderApproval } : {}),
    answerAsk: async (askId, answer) => {
      await adapter.answerAsk(askId, answer);
      channel.reload();
    },
    reactions,
    setReactions: (entryId, next) => setReactionsState(previous => {
      if (next) return { ...previous, [entryId]: next };
      const { [entryId]: _dropped, ...rest } = previous;
      return rest;
    }),
    ...(input.openWorker ? { openWorker: input.openWorker } : {}),
    copy: input.copy ?? writeClipboardText,
    readOnly: input.readOnly ?? false,
    now: input.now ?? Date.now(),
    activity,
    findTexts,
  } : null), [adapter, bot, channel, thread?.rootId, openThread, renderApproval, reactions, input.openWorker, input.copy, input.readOnly, input.now, activity, findTexts]);

  return {
    env,
    channel,
    thread: env ? thread : null,
    closeThread,
    focus,
    flashId,
    pending,
    send: (text, key, fields) => send(text, key, fields),
    retryPending: entry => { void send(entry.text, entry.key, entry.fields); },
    toggleStatus,
    locate,
  };
}
