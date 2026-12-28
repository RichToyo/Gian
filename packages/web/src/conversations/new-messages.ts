/**
 * New messages the owner doesn't see (v0.8.5), for the two pills over a
 * timeline: below, messages that came while the owner was further up; above,
 * the "New" line of a conversation or a session opened with more unread
 * messages than fit.
 *
 * What is on the screen is the browser's to say (IntersectionObserver); a
 * browser that doesn't, shows no pill: the messages are where they were.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { ConversationHistory } from './shared-types.js';

/**
 * The "New" line further up than what is on the screen, until the owner has
 * seen it once: `newId` is the message it stands over, null without one.
 */
export function useNewLineAbove(scroller: RefObject<HTMLElement | null>, scope: string, newId: string | number | null) {
  const [above, setAbove] = useState(false);
  useEffect(() => {
    setAbove(false);
    const line = scroller.current?.querySelector('.cv-new');
    if (!line || newId === null || typeof IntersectionObserver === 'undefined') return;
    const eye = new IntersectionObserver(entries => {
      const { isIntersecting, boundingClientRect, rootBounds } = entries.at(-1)!;
      if (isIntersecting) { setAbove(false); eye.disconnect(); return; }
      setAbove(Boolean(rootBounds && boundingClientRect.bottom <= rootBounds.top));
    }, { root: scroller.current });
    eye.observe(line);
    return () => eye.disconnect();
  }, [scroller, scope, newId]);
  const toAbove = useCallback(() => {
    scroller.current?.querySelector('.cv-new')?.scrollIntoView({ block: 'center' });
    setAbove(false);
  }, [scroller]);
  return { above, toAbove };
}

export function useNewMessages(scroller: RefObject<HTMLElement | null>, history: ConversationHistory | null, scope: string) {
  const endRef = useRef<HTMLElement>(null);
  const last = history?.items.at(-1) ?? null;
  const lastId = last?.id ?? null;
  const shown = history !== null;
  /** At the end of the list; true until the browser says otherwise. */
  const [atEnd, setAtEnd] = useState(true);
  /** The last message the owner had in front of them, by scope. */
  const seen = useRef<{ scope: string; id: string | null }>({ scope, id: null });
  if (seen.current.scope !== scope) seen.current = { scope, id: null };
  // Everything read already when it opens: nothing is new until more comes.
  if (seen.current.id === null && last && (last.seq <= history!.readThrough || atEnd)) seen.current.id = lastId;
  useLayoutEffect(() => { if (atEnd && lastId) seen.current.id = lastId; }, [atEnd, lastId]);

  useEffect(() => {
    const end = endRef.current;
    if (!end || !shown || typeof IntersectionObserver === 'undefined') return;
    const eye = new IntersectionObserver(entries => setAtEnd(entries.at(-1)!.isIntersecting), { root: scroller.current, rootMargin: '0px 0px 80px 0px' });
    eye.observe(end);
    return () => eye.disconnect();
  }, [scroller, scope, shown]);

  const newId = history?.items.find(item => item.seq > history.readThrough && item.author.kind !== 'owner')?.id ?? null;
  const { above, toAbove } = useNewLineAbove(scroller, scope, newId);

  const toBelow = useCallback(() => { const element = scroller.current; if (element) element.scrollTop = element.scrollHeight; }, [scroller]);
  return { endRef, below: !atEnd && lastId !== null && lastId !== seen.current.id && last!.author.kind !== 'owner', above, toBelow, toAbove };
}
