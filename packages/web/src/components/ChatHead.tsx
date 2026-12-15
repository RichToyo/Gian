import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { ChevronDown } from 'lucide-react';
import type { Session } from '@gian/shared';
import { useT } from '../i18n/index.js';
import { useChatChrome, useConversationMenu } from '../presentation/chat-chrome.js';
import { useSessionHeadTools } from '../panels8/SessionSide.js';
import '../styles/chat-head.css';

/**
 * A conversation's title bar under its tab (0.7.0 IDE shell): the title with
 * a caret, which opens the conversation menu, and on the right only the
 * status pill (which opens the Summary). Where the chat runs is in the top
 * bar; nothing else sits here.
 */
export function ChatHead({ session, status, scrollRef }: {
  session: Session;
  status?: ReactNode;
  /** The transcript below: once it is scrolled, a soft edge separates it
   *  from the header (owner 2026-12-03). */
  scrollRef?: RefObject<HTMLElement | null>;
}) {
  const t = useT();
  const chrome = useChatChrome(session.id);
  const menu = useConversationMenu();
  const scrolled = useScrolled(scrollRef);
  // 0.8 UI v2: a Session's Status | Files | Git sidebar tabs (top right),
  // when the App offers them.
  const tools = useSessionHeadTools(session.id);
  const title = session.name || t('coding.session.untitled');
  const editing = chrome?.segments.some(segment => segment.kind === 'session' && segment.editing) ?? false;
  return (
    <div className={`chat-head${scrolled ? ' scrolled' : ''}`} data-testid="chat-head">
      {editing && chrome ? (
        <RenameInput initial={session.name ?? ''} onSubmit={chrome.onRenameSubmit} onCancel={chrome.onRenameCancel} />
      ) : menu ? (
        <button
          type="button"
          className="ctitle"
          data-testid="chat-head-title"
          title={title}
          aria-haspopup="menu"
          aria-label={`${title} — ${t('coding.session.actions')}`}
          onClick={event => menu.open(session.id, event.currentTarget)}
        >
          <b>{title}</b>
          <ChevronDown size={14} aria-hidden />
        </button>
      ) : (
        <h2 className="chat-head-title" data-testid="chat-head-title">{title}</h2>
      )}
      {tools ? (
        // 0.8 Session header: title, status, then the sidebar tabs on the right.
        <>{status}<span className="chat-head-spacer" />{tools}</>
      ) : (
        <><span className="chat-head-spacer" />{status}</>
      )}
    </div>
  );
}

function RenameInput({ initial, onSubmit, onCancel }: {
  initial: string;
  onSubmit: (value: string) => void;
  onCancel: () => void;
}) {
  const t = useT();
  const [value, setValue] = useState(initial);
  const ref = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  return (
    <input
      ref={ref}
      className="ctitle-input"
      data-testid="chat-head-rename"
      aria-label={t('path.menu.rename')}
      value={value}
      onChange={event => setValue(event.target.value)}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === 'Enter') { done.current = true; onSubmit(value); }
        if (event.key === 'Escape') { done.current = true; onCancel(); }
      }}
      onBlur={() => { if (!done.current) onSubmit(value); }}
    />
  );
}

/** True while the element is scrolled away from its top. */
function useScrolled(scrollRef?: RefObject<HTMLElement | null>): boolean {
  const [scrolled, setScrolled] = useState(false);
  useEffect(() => {
    const element = scrollRef?.current;
    if (!element) return;
    const update = () => setScrolled(element.scrollTop > 2);
    element.addEventListener('scroll', update, { passive: true });
    update();
    return () => element.removeEventListener('scroll', update);
  }, [scrollRef]);
  return scrolled;
}
