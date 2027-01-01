import type { ComponentType } from 'react';
import { Copy, ExternalLink, GitFork, Languages, MessagesSquare, Columns2, Quote } from 'lucide-react';
import { type MenuEntry } from '../ui/index.js';
import { ONE_PANE } from '../workbench/this-window.js';

export interface MessageActsInput {
  /** What Copy, Quote and "Ask in a side chat" act on: the selected text
   *  inside the message, else the whole message. Null: a turn that said
   *  nothing, which can only be forked. */
  text: string | null;
  onCopy: (text: string) => unknown;
  onQuote: (() => void) | null;
  fork: { enabled: boolean; reason?: string; busy?: boolean; run: () => void } | null;
  /** `on`: the message's translation is shown under it. */
  translate: { enabled: boolean; label: string; on: boolean; run: () => void } | null;
  sideChat: { enabled: boolean; reason?: string; run: () => void } | null;
}

/** One thing that can be done with a message. */
export interface MessageAct {
  id: 'copy' | 'quote' | 'fork' | 'translate' | 'side-chat';
  label: string;
  /** What it does, where the name says too little. */
  hint?: string;
  icon: ComponentType<{ size?: number; 'aria-hidden'?: boolean }>;
  /** Not now. The menu greys it and says why; a bar leaves it out. */
  off?: { reason?: string };
  /** It is being done. */
  busy?: boolean;
  /** What it opens is open. */
  on?: boolean;
  /** Said for a moment after it, unless `run` came back with false. */
  done?: string;
  run: () => unknown;
}

/** What can be done with a message: the one list behind its right-click menu,
 *  the bar over its row and the foot of the last answer. */
export function messageActs({ text, onCopy, onQuote, fork, translate, sideChat }: MessageActsInput, t: (key: string) => string): MessageAct[] {
  const off = (action: { enabled: boolean; reason?: string }) => (action.enabled ? {} : { off: { ...(action.reason ? { reason: action.reason } : {}) } });
  return [
    ...(text !== null ? [{ id: 'copy' as const, label: t('messageMenu.copy'), icon: Copy, done: t('messageMenu.copied'), run: () => onCopy(text) }] : []),
    ...(text !== null && onQuote ? [{ id: 'quote' as const, label: t('messageMenu.quote'), icon: Quote, run: onQuote }] : []),
    ...(fork ? [{
      id: 'fork' as const, label: t('messageMenu.fork'), hint: t(fork.busy ? 'fork.forking' : 'fork.fromTurnTitle'), icon: GitFork,
      ...off(fork), ...(fork.busy ? { busy: true } : {}), run: fork.run,
    }] : []),
    ...(text !== null && translate ? [{
      id: 'translate' as const, label: translate.on ? t('messageMenu.hideTranslation') : translate.label, icon: Languages, on: translate.on, ...off(translate), run: translate.run,
    }] : []),
    ...(text !== null && sideChat ? [{ id: 'side-chat' as const, label: t('messageMenu.sideChat'), icon: MessagesSquare, ...off(sideChat), run: sideChat.run }] : []),
  ];
}

/** A message's right-click menu: Copy, Quote in reply, Fork from here,
 *  Translate, and Ask in a side chat. */
export function messageMenuEntries(acts: readonly MessageAct[]): MenuEntry[] {
  return acts.map(act => ({
    id: act.id,
    label: act.label,
    icon: act.icon,
    disabled: act.off !== undefined || act.busy === true,
    ...(act.off?.reason ? { tip: act.off.reason } : {}),
    ...(act.done ? { done: act.done } : {}),
    onSelect: act.run,
  }));
}

/** A Worker line's right-click menu: open it beside the conversation (the
 *  other pane) or as a tab here. */
export function workerLineMenuEntries(input: {
  title: string;
  side: 'left' | 'right';
  onOpenBeside: () => void;
  onOpenHere: () => void;
}, t: (key: string) => string): MenuEntry[] {
  return [
    { kind: 'header', id: 'head', label: input.title },
    ...(ONE_PANE ? [] : [{
      id: 'open-beside',
      label: t(input.side === 'left' ? 'rowMenu.openLeft' : 'rowMenu.openRight'),
      icon: Columns2,
      onSelect: input.onOpenBeside,
    }]),
    { id: 'open-here', label: t('rowMenu.newTab'), icon: ExternalLink, onSelect: input.onOpenHere },
  ];
}
