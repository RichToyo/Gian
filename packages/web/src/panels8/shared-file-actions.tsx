/**
 * What can be done with a file somebody shared, wherever it is shown: on its
 * message, in "Files" of the conversation, in Preview. One click opens it in
 * Preview as a passing tab, a double click or a click with Cmd in one that
 * stays; the menu (right-click, Shift+F10, the file's "…") has the rest.
 */
import { useMemo } from 'react';
import { Download, ExternalLink, MoreHorizontal } from 'lucide-react';
import { useT } from '../i18n/index.js';
import { IconButton, useAnchoredMenu, type MenuEntry } from '../ui/index.js';
import { usePreviewRoute, type AttachmentPreview } from './preview-routing.js';
import { useSaveFile } from './shared-file.js';

/** As long as a double click takes at most, by the Mac's own setting. */
const SECOND_CLICK_MS = 600;

let forget: (() => void) | null = null;

/**
 * The first click of a double click can open Preview, and then the page is
 * narrower: the second one would meet another card, or nothing. Wherever it
 * lands, it does this and nothing else (`detail` counts as the system does).
 * A PDF that is there by then is a page of its own, and Preview's edge takes
 * every press for a drag: until the click can't come any more, neither gets the
 * pointer (panels-v08.css).
 */
export function onSecondClick(act: () => void): void {
  forget?.();
  const wait = new AbortController();
  forget = () => wait.abort();
  const letGo = () => document.body.classList.remove('second-click');
  document.body.classList.add('second-click');
  const late = setTimeout(letGo, SECOND_CLICK_MS);
  wait.signal.addEventListener('abort', () => { clearTimeout(late); letGo(); });
  window.addEventListener('mousedown', event => {
    wait.abort();
    if (event.detail !== 2 || event.button !== 0) return;
    const rest = new AbortController();
    const swallow = (other: MouseEvent) => {
      // A key or a script "clicks", too: with no count.
      if (other.detail === 0) return;
      other.preventDefault();
      other.stopImmediatePropagation();
    };
    for (const type of ['click', 'dblclick'] as const) window.addEventListener(type, swallow, { capture: true, signal: rest.signal });
    window.addEventListener('mousedown', () => rest.abort(), { capture: true, signal: rest.signal });
    swallow(event);
    act();
  }, { capture: true, signal: wait.signal });
}

export function useSharedFileActions() {
  const t = useT();
  const route = usePreviewRoute();
  const save = useSaveFile();
  return useMemo(() => {
    const open = (file: AttachmentPreview, pin: boolean) => {
      if (!route) { void save(file); return; }
      route.openAttachment({ ...file, name: file.name || t('im.history.unnamed') }, { pin });
      if (!pin) onSecondClick(() => open(file, true));
    };
    const entries = (file: AttachmentPreview): MenuEntry[] => [
      ...(route ? [{ id: 'new-tab', label: t('rowMenu.newTab'), icon: ExternalLink, onSelect: () => open(file, true) }] : []),
      { id: 'download', label: t('message.attachment.download'), icon: Download, onSelect: () => { void save(file); } },
    ];
    return { open, save, entries };
  }, [t, route, save]);
}

/** The "…" of a file, for its menu. */
export function FileMore({ name, entries, className, skipTab = false }: {
  name: string;
  entries: () => MenuEntry[];
  className: string;
  /** In a list that the arrow keys walk through. */
  skipTab?: boolean;
}) {
  const t = useT();
  const open = useAnchoredMenu();
  return (
    <IconButton size="sm" icon={<MoreHorizontal />} label={t('im.history.more').replace('{name}', () => name)} hint={t('im.acts.more')} className={className}
                aria-haspopup="menu" {...(skipTab && { tabIndex: -1 })} onClick={event => open(event, entries(), { label: name })} />
  );
}
