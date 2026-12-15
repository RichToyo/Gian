/**
 * The IM composer plus the @ mention picker (M3, B3): typing `@` lists
 * room members first, then the rest of the directory; two Bots with one
 * name are told apart by host ("This Mac" / "@ host"). ↑ ↓ move, Enter
 * or Tab pick, Esc closes.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { invalidateCompanyIm, useCompanyImApi, useImMentionSearch, type ImMentionCandidate } from '../index.js';
import { ImRichComposer, type ImRichComposerHandle } from './ImRichComposer.js';
import { MemberAvatar } from './parts.js';

export function MessageComposer({ conversationId, placeholder, onSubmit, disabled, disabledNote, extra, testId, draftRoot, initialDraft }: {
  conversationId: string; placeholder: string; onSubmit: (markdown: string) => Promise<boolean>;
  disabled?: boolean; disabledNote?: ReactNode; extra?: ReactNode; testId: string;
  /** M4: save this composer as a draft (thread replies pass their root). Undefined = no drafts. */
  draftRoot?: string | null;
  /** M4: the saved draft to Resume into the composer once. */
  initialDraft?: string;
}) {
  const ref = useRef<ImRichComposerHandle>(null);
  const api = useCompanyImApi();
  const drafting = draftRoot !== undefined && api.supports('saveDraft');
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastSaved = useRef<string | null>(initialDraft ?? null);
  // Resume only the draft present at mount (the parent remounts once drafts load);
  // later saves of what you're typing must never overwrite the editor.
  useEffect(() => {
    if (initialDraft) setTimeout(() => ref.current?.setMarkdown(initialDraft), 0);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => { if (saveTimer.current) clearTimeout(saveTimer.current); }, []);
  const saveDraft = useCallback((markdown: string) => {
    if (!drafting) return;
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => {
      const body = markdown.trim();
      if (body === (lastSaved.current ?? '')) return;
      lastSaved.current = body;
      void api.saveDraft(conversationId, draftRoot ?? null, body).then(result => { if (result.ok) invalidateCompanyIm(); });
    }, 700);
  }, [api, conversationId, draftRoot, drafting]);
  const submit = useCallback(async (markdown: string) => {
    const sent = await onSubmit(markdown);
    if (sent && drafting) {
      if (saveTimer.current) clearTimeout(saveTimer.current);
      lastSaved.current = '';
      void api.saveDraft(conversationId, draftRoot ?? null, '').then(result => { if (result.ok) invalidateCompanyIm(); });
    }
    return sent;
  }, [onSubmit, drafting, api, conversationId, draftRoot]);
  const [query, setQuery] = useState<string | null>(null);
  const [index, setIndex] = useState(0);
  const search = useImMentionSearch(query, conversationId);
  const candidates = query === null ? [] : search.data ?? [];
  const live = useRef({ query, candidates, index });
  live.current = { query, candidates, index };
  useEffect(() => { setIndex(0); }, [query]);

  const pick = useCallback((candidate: ImMentionCandidate) => {
    const q = live.current.query ?? '';
    ref.current?.replaceBeforeCaret(q.length + 1, `@${candidate.member.handle} `);
    setQuery(null);
    ref.current?.focus();
  }, []);
  const intercept = useCallback((key: 'ArrowUp' | 'ArrowDown' | 'Enter' | 'Tab' | 'Escape') => {
    const { query: q, candidates: list, index: i } = live.current;
    if (q === null) return false;
    if (key === 'Escape') { setQuery(null); return true; }
    if (!list.length) return false;
    if (key === 'ArrowDown') { setIndex((i + 1) % list.length); return true; }
    if (key === 'ArrowUp') { setIndex((i - 1 + list.length) % list.length); return true; }
    pick(list[Math.min(i, list.length - 1)]!);
    return true;
  }, [pick]);
  const onChange = useCallback((markdown: string) => {
    saveDraft(markdown);
    // Read the caret after Lexical commits this update.
    setTimeout(() => {
      const before = ref.current?.textBeforeCaret() ?? '';
      const match = /(?:^|\s)@([\w.-]{0,32})$/.exec(before);
      setQuery(match ? match[1]! : null);
    }, 0);
  }, [saveDraft]);

  const picker = query !== null && candidates.length > 0 ? (
    <div className="ima-picker" role="listbox" aria-label="Mention" data-testid="im-mention-picker">
      {candidates.map((candidate, i) => {
        const m = candidate.member;
        const where = m.kind === 'bot' ? (m.is_local ? 'This Mac' : `@ ${m.host_label ?? 'another Mac'}`) : m.access === 'read_only' ? 'Read-only' : '';
        return (
          <button key={m.id} type="button" role="option" aria-selected={i === index} className={`ima-picker-row${i === index ? ' on' : ''}`}
                  onMouseDown={event => event.preventDefault()} onClick={() => pick(candidate)} data-testid="im-mention-option">
            <MemberAvatar member={m} size={22} />
            <b>{m.display_name}</b><span className="ima-picker-handle">@{m.handle}</span>
            <span className="fill" />
            {where && <span className={`ima-picker-where${m.kind === 'bot' && !m.is_local ? ' remote' : ''}`}>{where}</span>}
            {!candidate.conversation_member && <span className="ima-picker-out">Not in this room</span>}
          </button>
        );
      })}
    </div>
  ) : null;

  return (
    <ImRichComposer ref={ref} placeholder={placeholder} onSubmit={submit} onChange={onChange} onKeyIntercept={intercept}
                    disabled={disabled} disabledNote={disabledNote} extra={extra} overlay={picker} testId={testId} />
  );
}
