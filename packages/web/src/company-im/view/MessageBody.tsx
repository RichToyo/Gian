/** A company IM message body: light markdown, @mentions, and path / URL links (M1; Rev 3 Q20 / Rev 4 D4). */
import { Fragment, type ReactNode } from 'react';
import { FileText } from 'lucide-react';
import type { ImMember } from '../types.js';
import { blocks, tokenize } from './model.js';

export interface LinkHandlers {
  /** A URL opens the Browser view in Panel 2. */
  onOpenUrl?: (url: string) => void;
  /** A path opens a Preview tab in Panel 2. */
  onOpenPath?: (path: string, line?: number) => void;
  /** An @mention opens that member's profile. */
  onOpenMember?: (member: ImMember) => void;
}

function Inline({ text, members, links }: { text: string; members: readonly ImMember[]; links: LinkHandlers }) {
  return <>{tokenize(text).map((token, i): ReactNode => {
    switch (token.kind) {
      case 'text': return <Fragment key={i}>{token.text}</Fragment>;
      case 'code': return <code key={i} className="imb-code">{token.text}</code>;
      case 'bold': return <strong key={i}>{token.text}</strong>;
      case 'italic': return <em key={i}>{token.text}</em>;
      case 'strike': return <s key={i}>{token.text}</s>;
      case 'url': return (
        <a key={i} href={token.url} className="imb-link" target="_blank" rel="noreferrer noopener" data-testid="im-url"
           onClick={event => { if (links.onOpenUrl) { event.preventDefault(); links.onOpenUrl(token.url); } }}>
          {token.url.replace(/^https?:\/\//, '')}
        </a>
      );
      case 'path': return (
        <button key={i} type="button" className="imb-path" data-testid="im-path" title={`Open ${token.path} in Preview`}
                onClick={() => links.onOpenPath?.(token.path, token.line)}>
          <FileText aria-hidden />{token.path}{token.line ? `:${token.line}` : ''}
        </button>
      );
      case 'mention': {
        const member = members.find(m => m.handle.toLowerCase() === token.handle.toLowerCase());
        if (!member) return <Fragment key={i}>@{token.handle}</Fragment>;
        return (
          <button key={i} type="button" className={`imb-mention${member.is_local && member.kind === 'human' ? ' me' : ''}`}
                  onClick={() => links.onOpenMember?.(member)} data-testid="im-mention">@{member.handle}</button>
        );
      }
    }
  })}</>;
}

export function MessageBody({ body, members, links }: { body: string; members: readonly ImMember[]; links: LinkHandlers }) {
  return (
    <div className="imb">
      {blocks(body).map((block, i) => {
        switch (block.kind) {
          case 'p': return <p key={i}><Inline text={block.text} members={members} links={links} /></p>;
          case 'quote': return <blockquote key={i}><Inline text={block.text} members={members} links={links} /></blockquote>;
          case 'pre': return <pre key={i}><code>{block.text}</code></pre>;
          case 'ul': return <ul key={i}>{block.items.map((item, j) => <li key={j}><Inline text={item} members={members} links={links} /></li>)}</ul>;
          case 'ol': return <ol key={i}>{block.items.map((item, j) => <li key={j}><Inline text={item} members={members} links={links} /></li>)}</ol>;
        }
      })}
    </div>
  );
}
