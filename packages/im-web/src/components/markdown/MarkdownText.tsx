import { Fragment, type ReactNode } from 'react';
import { PathChip, isLocalPath } from './PathChip';

function inline(text: string): ReactNode[] {
  const tokens = text.split(/(\*\*[^*]+\*\*|__[^_]+__|\*[^*]+\*|`[^`]+`|\[[^\]]+\]\([^)]+\)|file:\/\/\S+|~\/\S+|\/Users\/\S+|\/home\/\S+|[A-Za-z]:[\\/]\S+|gian:\/\/\S+)/g);
  return tokens.filter(Boolean).map((token, index) => {
    if (isLocalPath(token)) return <PathChip path={token} key={index} />;
    if (/^(\*\*|__)/.test(token)) return <strong key={index}>{inline(token.slice(2, -2))}</strong>;
    if (token.startsWith('*')) return <em key={index}>{inline(token.slice(1, -1))}</em>;
    if (token.startsWith('`')) return isLocalPath(token.slice(1, -1)) ? <PathChip path={token.slice(1, -1)} key={index} /> : <code key={index}>{token.slice(1, -1)}</code>;
    const link = token.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
    if (link) { const label = link[1]!; const href = link[2]!; return isLocalPath(href) ? <PathChip path={href} key={index} /> : /^(https?:\/\/|mailto:|\/im\/)/.test(href) ? <a key={index} href={href} target={href.startsWith('http') ? '_blank' : undefined} rel="noopener noreferrer">{label}</a> : <Fragment key={index}>{label}</Fragment>; }
    return <Fragment key={index}>{token}</Fragment>;
  });
}

export function MarkdownText({ children }: { children: string }) {
  const lines = children.split('\n');
  const line = () => lines[index]!;
  const blocks: ReactNode[] = [];
  let index = 0;
  while (index < lines.length) {
    if (line().startsWith('```')) {
      const language = line().slice(3);
      const code: string[] = [];
      index++;
      while (index < lines.length && !line().startsWith('```')) code.push(lines[index++]!);
      index++;
      const value = code.join('\n');
      blocks.push(<div className="code-wrap" key={blocks.length}>{language && <small>{language}</small>}<button type="button" onClick={() => void navigator.clipboard?.writeText(value)}>Copy</button><pre><code>{value}</code></pre></div>);
      continue;
    }
    if (line().includes('|') && /^\s*\|?[\s:|-]+\|/.test(lines[index + 1] ?? '')) {
      const headers = line().split('|').filter(Boolean).map(value => value.trim());
      index += 2;
      const rows: string[][] = [];
      while (index < lines.length && line().includes('|')) rows.push(lines[index++]!.split('|').filter(Boolean).map(value => value.trim()));
      blocks.push(<div className="table-wrap" key={blocks.length}><table><thead><tr>{headers.map(value => <th key={value}>{inline(value)}</th>)}</tr></thead><tbody>{rows.map((row, rowIndex) => <tr key={rowIndex}>{row.map((value, cell) => <td key={cell}>{inline(value)}</td>)}</tr>)}</tbody></table></div>);
      continue;
    }
    if (/^[-*] /.test(line())) {
      const items: string[] = [];
      while (index < lines.length && /^[-*] /.test(line())) items.push(lines[index++]!.slice(2));
      blocks.push(<ul key={blocks.length}>{items.map((item, at) => <li key={at}>{inline(item)}</li>)}</ul>);
      continue;
    }
    if (line().startsWith('> ')) { blocks.push(<blockquote key={blocks.length}>{inline(lines[index++]!.slice(2))}</blockquote>); continue; }
    if (line()) blocks.push(<p key={blocks.length}>{inline(line())}</p>);
    index++;
  }
  return <div className="markdown">{blocks}</div>;
}
