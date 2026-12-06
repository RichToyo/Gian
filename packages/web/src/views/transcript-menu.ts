import { Copy, ExternalLink, GitFork, Languages, MessagesSquare, Columns2, Quote } from 'lucide-react';
import type { ContextMenuEntry } from '../components/ContextMenu.js';

export interface MessageMenuInput {
  /** What Copy, Quote and Translate act on: the selected text inside the
   *  message, else the whole message. */
  text: string;
  onCopy: (text: string) => void;
  onQuote: (() => void) | null;
  fork: { enabled: boolean; reason?: string; run: () => void } | null;
  translate: { enabled: boolean; label: string; run: () => void } | null;
  sideChat: { enabled: boolean; reason?: string; run: () => void } | null;
}

/** A message's right-click menu (0.7.0 IDE shell): Copy, Quote in reply,
 *  Fork from here, Translate, and Ask in a side chat. */
export function messageMenuEntries(input: MessageMenuInput, t: (key: string) => string): ContextMenuEntry[] {
  const entries: ContextMenuEntry[] = [
    { id: 'copy', label: t('messageMenu.copy'), icon: Copy, onSelect: () => input.onCopy(input.text) },
  ];
  if (input.onQuote) entries.push({ id: 'quote', label: t('messageMenu.quote'), icon: Quote, onSelect: input.onQuote });
  if (input.fork) {
    entries.push({
      id: 'fork',
      label: t('messageMenu.fork'),
      icon: GitFork,
      disabled: !input.fork.enabled,
      ...(input.fork.reason ? { title: input.fork.reason } : {}),
      onSelect: input.fork.run,
    });
  }
  if (input.translate) {
    entries.push({
      id: 'translate',
      label: input.translate.label,
      icon: Languages,
      disabled: !input.translate.enabled,
      onSelect: input.translate.run,
    });
  }
  if (input.sideChat) {
    entries.push({
      id: 'side-chat',
      label: t('messageMenu.sideChat'),
      icon: MessagesSquare,
      disabled: !input.sideChat.enabled,
      ...(input.sideChat.reason ? { title: input.sideChat.reason } : {}),
      onSelect: input.sideChat.run,
    });
  }
  return entries;
}

/** A Worker line's right-click menu: open it beside the conversation (the
 *  other pane) or as a tab here. */
export function workerLineMenuEntries(input: {
  title: string;
  side: 'left' | 'right';
  onOpenBeside: () => void;
  onOpenHere: () => void;
}, t: (key: string) => string): ContextMenuEntry[] {
  return [
    { kind: 'header', id: 'head', label: input.title },
    {
      id: 'open-beside',
      label: t(input.side === 'left' ? 'rowMenu.openLeft' : 'rowMenu.openRight'),
      icon: Columns2,
      onSelect: input.onOpenBeside,
    },
    { id: 'open-here', label: t('rowMenu.keepOpen'), icon: ExternalLink, onSelect: input.onOpenHere },
  ];
}
