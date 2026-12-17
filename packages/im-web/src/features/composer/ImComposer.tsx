import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Paperclip, Send, X } from 'lucide-react';
import type { Attachment, SendMessageRequest } from '../../api/contract';
import { isMock, upload } from '../../api/http';
import { draftKey, readDraft, writeDraft } from '../../stores/drafts';
import { useSession } from '../../stores/session';

export function ImComposer({ conversationId, rootId = null, conversationName, disabled = false, onSend }: {
  conversationId: string;
  rootId?: string | null;
  conversationName: string;
  disabled?: boolean;
  onSend: (request: SendMessageRequest) => void;
}) {
  const { session } = useSession();
  const key = session ? draftKey(session.member.id, conversationId, rootId ?? undefined) : '';
  const [text, setText] = useState(() => readDraft(key));
  const [alsoSend, setAlsoSend] = useState(false);
  const [items, setItems] = useState<{ attachment?: Attachment; name: string; progress: number }[]>([]);
  const area = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { setText(readDraft(key)); setItems([]); }, [key]);
  useEffect(() => { if (key) writeDraft(key, text); }, [key, text]);
  useEffect(() => { if (area.current) { area.current.style.height = 'auto'; area.current.style.height = `${Math.min(area.current.scrollHeight, 280)}px`; } }, [text]);
  const send = () => {
    if (disabled || (!text.trim() && !items.length) || items.some(item => !item.attachment)) return;
    onSend({ client_msg_id: crypto.randomUUID(), body: text.trim(), root_id: rootId, mentions: [], attachment_ids: items.flatMap(item => item.attachment ? [item.attachment.id] : []), also_send: alsoSend });
    setText(''); setItems([]); setAlsoSend(false); area.current?.focus();
  };
  const keyDown = (event: KeyboardEvent) => {
    const mobile = matchMedia('(max-width: 767px), (pointer: coarse)').matches;
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && (!mobile || event.metaKey || event.ctrlKey)) { event.preventDefault(); send(); }
  };
  const files = async (files: FileList | null) => {
    for (const file of Array.from(files ?? []).slice(0, 10 - items.length)) {
      const index = items.length;
      setItems(previous => [...previous, { name: file.name, progress: 0 }]);
      if (isMock) {
        const attachment = { id: crypto.randomUUID(), conversation_id: conversationId, uploader_id: session?.member.id ?? '', message_id: null, name: file.name, mime: file.type, size: file.size, url: URL.createObjectURL(file), thumbnail_url: file.type.startsWith('image/') ? URL.createObjectURL(file) : null, created_at: new Date().toISOString(), expires_at: null };
        setItems(previous => previous.map((item, at) => at === index ? { attachment, name: file.name, progress: 100 } : item));
      } else {
        try { const attachment = await upload(conversationId, file, progress => setItems(previous => previous.map((item, at) => at === index ? { ...item, progress } : item))); setItems(previous => previous.map((item, at) => at === index ? { attachment, name: file.name, progress: 100 } : item)); }
        catch { setItems(previous => previous.map((item, at) => at === index ? { ...item, progress: -1 } : item)); }
      }
    }
  };
  return <div className="composer"><div className="attachment-tray">{items.map((item, index) => <div className="upload-chip" key={`${item.name}-${index}`}><span>{item.name} {item.progress < 0 ? 'Failed' : item.progress < 100 ? `${item.progress}%` : ''}</span><button aria-label={`Remove ${item.name}`} onClick={event => { event.stopPropagation(); setItems(previous => previous.filter((_, at) => at !== index)); }}><X size={14} /></button></div>)}</div><textarea ref={area} rows={1} value={text} onChange={event => setText(event.target.value)} onKeyDown={keyDown} placeholder={rootId ? 'Reply...' : `Message ${conversationName}`} disabled={disabled} /><div className="composer-tools"><label className="icon-button" aria-label="Attach files"><Paperclip size={18} /><input type="file" multiple hidden onChange={event => void files(event.target.files)} /></label>{rootId && session?.capabilities.includes('also_send') && <label className="also-send"><input type="checkbox" checked={alsoSend} onChange={event => setAlsoSend(event.target.checked)} />Also send to channel</label>}<button className="send-button" aria-label="Send message" disabled={disabled || (!text.trim() && !items.length)} onClick={send}><Send size={18} /></button></div></div>;
}
