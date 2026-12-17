import { useState } from 'react';
import { Download, File, X } from 'lucide-react';
import type { Attachment } from '../../api/contract';

export function AttachmentGrid({ attachments }: { attachments: Attachment[] }) {
  const [lightbox, setLightbox] = useState<Attachment | null>(null);
  return <><div className="attachment-grid">{attachments.map(attachment => attachment.mime.startsWith('image/')
    ? <button className="thumbnail" key={attachment.id} onClick={() => setLightbox(attachment)}><img src={attachment.thumbnail_url ?? attachment.url} alt={attachment.name} /></button>
    : <a className="file-card" href={attachment.url} download={attachment.name} key={attachment.id}><File /><span>{attachment.name}<small>{Math.ceil(attachment.size / 1024)} KB</small></span><Download size={16} /></a>)}</div>
    {lightbox && <div className="lightbox" role="dialog" aria-modal="true" onClick={() => setLightbox(null)}><header>{lightbox.name}<a href={lightbox.url} download={lightbox.name} onClick={event => event.stopPropagation()}><Download /></a><button aria-label="Close image" onClick={() => setLightbox(null)}><X /></button></header><img src={lightbox.url} alt={lightbox.name} onClick={event => event.stopPropagation()} /></div>}
  </>;
}
