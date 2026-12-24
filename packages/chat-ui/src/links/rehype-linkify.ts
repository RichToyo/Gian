interface HastNode {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
}

const TARGET_RE = /\b(?:https?:\/\/|file:\/\/|mailto:)[^\s<>"'`]+|(?<![\w/])(?:~\/|\/(?:Users|Applications|Volumes|Library|tmp|var|opt|etc|home)\/|[A-Za-z]:\\)[^\s<>"'`]+/gi;
const TRAILING = new Set([...'.,;:!?)]}\'"\uff0c\u3002\uff1b\uff1a\uff01\uff1f\u3001\uff09\u3011\u300b']);

function trimTarget(raw: string): string {
  let value = raw;
  while (value && TRAILING.has(value.at(-1)!)) {
    const last = value.at(-1)!;
    const pair: readonly [string, string] | null = last === ')' ? ['(', ')'] : last === ']' ? ['[', ']'] : last === '}' ? ['{', '}'] : last === '\uff09' ? ['\uff08', '\uff09'] : last === '\u3011' ? ['\u3010', '\u3011'] : null;
    if (pair) {
      const opens = value.split(pair[0]).length - 1;
      const closes = value.split(pair[1]).length - 1;
      if (closes <= opens) break;
    }
    value = value.slice(0, -1);
  }
  return value;
}

function filePath(raw: string): { path: string; line?: number } | null {
  let path = raw.replace(/^file:\/\/(?:localhost)?/i, '');
  try { path = decodeURI(path); } catch { /* Keep the typed path. */ }
  if (!path || (!path.startsWith('/') && !path.startsWith('~/') && !/^[A-Za-z]:[\\/]/.test(path))) return null;
  const suffix = /:(\d+)(?::\d+)?$/.exec(path);
  if (suffix) path = path.slice(0, suffix.index);
  return { path, ...(suffix ? { line: Number(suffix[1]) } : {}) };
}

function fileProperties(raw: string): Record<string, unknown> | null {
  const file = filePath(raw);
  if (!file) return null;
  return {
    className: ['file-link', 'file-link-auto'],
    dataFileAbs: file.path,
    ...(file.line != null ? { dataFileLine: String(file.line) } : {}),
  };
}

function splitText(value: string): HastNode[] {
  const out: HastNode[] = [];
  let position = 0;
  for (const match of value.matchAll(TARGET_RE)) {
    const target = trimTarget(match[0]);
    if (!target) continue;
    const start = match.index;
    const end = start + target.length;
    if (start < position) continue;
    const file = /^(?:file:\/\/|~\/|\/|[A-Za-z]:\\)/i.test(target) ? fileProperties(target) : null;
    const properties = file ?? (/^(?:https?:\/\/|mailto:)/i.test(target) ? { href: target } : null);
    if (!properties) continue;
    if (start > position) out.push({ type: 'text', value: value.slice(position, start) });
    out.push({ type: 'element', tagName: 'a', properties, children: [{ type: 'text', value: target }] });
    position = end;
  }
  if (position === 0) return [{ type: 'text', value }];
  if (position < value.length) out.push({ type: 'text', value: value.slice(position) });
  return out;
}

export function rehypeLinkifyTargets() {
  const walk = (node: HastNode, skip: boolean) => {
    if (!node.children) return;
    const children: HastNode[] = [];
    for (const child of node.children) {
      if (child.type === 'text' && !skip) children.push(...splitText(child.value ?? ''));
      else {
        if (child.type === 'element') {
          if (child.tagName === 'a' && child.properties?.dataFileAbs == null && typeof child.properties?.href === 'string') {
            if (/^file:\/\//i.test(child.properties.href)) {
              const properties = fileProperties(child.properties.href);
              if (properties) child.properties = { ...child.properties, ...properties };
            } else if (/^https?:\/\//i.test(child.properties.href) && child.children?.length === 1 && child.children[0]?.type === 'text') {
              const text = child.children[0].value ?? '';
              if (/^https?:\/\//i.test(text)) child.properties = { ...child.properties, href: trimTarget(text) };
            }
          }
          walk(child, skip || child.tagName === 'a' || child.tagName === 'pre');
        }
        children.push(child);
      }
    }
    node.children = children;
  };
  return (tree: HastNode) => walk(tree, false);
}
