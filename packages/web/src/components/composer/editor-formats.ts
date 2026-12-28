/**
 * What a draft is made of, for the one editor of both composers (v0.8.5). A
 * session's draft is a document: text and chips in order. A message's draft is
 * one Markdown text, which the Host keeps. Both are read from and written to
 * the same editor; each keeps its own conversion to the letter, so a stored
 * draft and a sent message never change their words.
 */
import { $isHeadingNode, $isQuoteNode } from '@lexical/rich-text';
import { $isListItemNode, $isListNode, type ListNode } from '@lexical/list';
import { $isLinkNode } from '@lexical/link';
import { $isCodeNode, type CodeNode } from '@lexical/code-core';
import {
  $convertFromMarkdownString, $convertToMarkdownString, $generateNodesFromMarkdownString,
  BOLD_ITALIC_STAR, BOLD_ITALIC_UNDERSCORE, BOLD_STAR, BOLD_UNDERSCORE, CODE, HEADING, INLINE_CODE, ITALIC_STAR, ITALIC_UNDERSCORE,
  LINK, ORDERED_LIST, QUOTE, STRIKETHROUGH, UNORDERED_LIST, type Transformer,
} from '@lexical/markdown';
import {
  $createParagraphNode, $createTextNode, $getRoot, $isElementNode, $isLineBreakNode, $isParagraphNode, $isTextNode,
  type ElementNode, type LexicalNode, type TextNode,
} from 'lexical';
import { normalizeComposerDocument, type ComposerDocument, type ComposerReferenceSegment } from '@gian/shared';
import { $createReferenceNode, $isReferenceNode } from './reference-node.js';

export interface EditorFormat<Value> {
  /** The Markdown it knows, also while you type. */
  transformers: Transformer[];
  /** What is in the box. In a read or an update of the editor. */
  read: () => Value;
  /** Puts it in the box instead of what is there. In an update. */
  write: (value: Value) => void;
}

// In-scope markdown only: headings, bold/italic/strikethrough, inline code,
// lists, blockquote, and code fences. Tables, math, mermaid, checklists,
// highlight, and horizontal rules stay out of the composer.
const DOCUMENT_MARKDOWN: Transformer[] = [
  HEADING,
  QUOTE,
  UNORDERED_LIST,
  ORDERED_LIST,
  CODE,
  INLINE_CODE,
  BOLD_ITALIC_STAR,
  BOLD_ITALIC_UNDERSCORE,
  BOLD_STAR,
  BOLD_UNDERSCORE,
  ITALIC_STAR,
  ITALIC_UNDERSCORE,
  STRIKETHROUGH,
  LINK,
];

/** A message has no headings, as in the messages around it. */
export const MESSAGE_MARKDOWN: Transformer[] = [
  QUOTE, UNORDERED_LIST, ORDERED_LIST, CODE, INLINE_CODE, BOLD_ITALIC_STAR, BOLD_STAR, BOLD_UNDERSCORE,
  ITALIC_STAR, ITALIC_UNDERSCORE, STRIKETHROUGH, LINK,
];

type DocPart =
  | { kind: 'text'; text: string }
  | { kind: 'reference'; reference: ComposerReferenceSegment };

function textPart(text: string): DocPart {
  return { kind: 'text', text };
}

function inlineCodeMarkdown(text: string): string {
  const runs = text.match(/`+/g);
  const longest = runs ? Math.max(...runs.map(run => run.length)) : 0;
  const fence = '`'.repeat(longest + 1);
  // CommonMark: a span that starts or ends with a backtick needs padding.
  const content = text.startsWith('`') || text.endsWith('`') ? ` ${text} ` : text;
  return fence + content + fence;
}

function textNodeMarkdown(node: TextNode): string {
  const text = node.getTextContent();
  if (!text) return '';
  if (node.hasFormat('code')) return inlineCodeMarkdown(text);
  const markers = (node.hasFormat('bold') ? '**' : '')
    + (node.hasFormat('strikethrough') ? '~~' : '')
    + (node.hasFormat('italic') ? '*' : '');
  if (!markers) return text;
  // CommonMark flanking: markers must hug non-whitespace, so leading and
  // trailing spaces stay outside them.
  const match = text.match(/^(\s*)(\S(?:[\s\S]*\S)?)(\s*)$/);
  if (!match) return text;
  return match[1] + markers + match[2] + markers + match[3];
}

function appendInlineParts(node: ElementNode, parts: DocPart[]): void {
  for (const child of node.getChildren()) {
    if ($isReferenceNode(child)) {
      parts.push({ kind: 'reference', reference: child.reference() });
      continue;
    }
    if ($isLineBreakNode(child)) {
      parts.push(textPart('\n'));
      continue;
    }
    if ($isTextNode(child)) {
      parts.push(textPart(textNodeMarkdown(child)));
      continue;
    }
    if ($isLinkNode(child)) {
      const inner: DocPart[] = [];
      appendInlineParts(child, inner);
      const label = inner.map(part => (
        part.kind === 'text' ? part.text : `"${part.reference.label}"`
      )).join('');
      parts.push(textPart(`[${label}](${child.getURL()})`));
      continue;
    }
    if ($isElementNode(child)) {
      appendInlineParts(child, parts);
      continue;
    }
    parts.push(textPart(child.getTextContent()));
  }
}

// Applies `first` at the start of the parts and `next` after every soft
// newline inside text parts, so a chip keeps sitting between prefixed lines.
function prefixParts(parts: DocPart[], first: string, next: string): DocPart[] {
  const out: DocPart[] = [textPart(first)];
  for (const part of parts) {
    if (part.kind === 'reference') out.push(part);
    else out.push(textPart(part.text.replace(/\n/g, `\n${next}`)));
  }
  return out;
}

function listParts(list: ListNode, depth: number): DocPart[] {
  const parts: DocPart[] = [];
  const ordered = list.getListType() === 'number';
  const start = list.getStart();
  let index = 0;
  for (const item of list.getChildren()) {
    if (!$isListItemNode(item)) continue;
    if (parts.length > 0) parts.push(textPart('\n'));
    const marker = ordered ? `${start + index}. ` : '- ';
    index += 1;
    const indent = '  '.repeat(depth);
    const inline: DocPart[] = [];
    const nested: ListNode[] = [];
    for (const child of item.getChildren()) {
      if ($isListNode(child)) nested.push(child);
      else if ($isReferenceNode(child)) inline.push({ kind: 'reference', reference: child.reference() });
      else if ($isLineBreakNode(child)) inline.push(textPart('\n'));
      else if ($isTextNode(child)) inline.push(textPart(textNodeMarkdown(child)));
      else if ($isElementNode(child)) appendInlineParts(child, inline);
    }
    parts.push(...prefixParts(inline, indent + marker, indent + ' '.repeat(marker.length)));
    for (const nestedList of nested) {
      parts.push(textPart('\n'));
      parts.push(...listParts(nestedList, depth + 1));
    }
  }
  return parts;
}

function codeParts(node: CodeNode): DocPart[] {
  const inner: DocPart[] = [];
  for (const child of node.getChildren()) {
    if ($isReferenceNode(child)) inner.push({ kind: 'reference', reference: child.reference() });
    else if ($isLineBreakNode(child)) inner.push(textPart('\n'));
    else inner.push(textPart(child.getTextContent()));
  }
  const text = inner.map(part => part.kind === 'text' ? part.text : '').join('');
  const runs = text.match(/`{3,}/g);
  const longest = runs ? Math.max(...runs.map(run => run.length)) : 2;
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return [textPart(fence + (node.getLanguage() ?? '') + '\n'), ...inner, textPart('\n' + fence)];
}

function blockParts(node: LexicalNode): DocPart[] {
  if ($isHeadingNode(node)) {
    const inline: DocPart[] = [];
    appendInlineParts(node, inline);
    return [textPart('#'.repeat(Number(node.getTag().slice(1))) + ' '), ...inline];
  }
  if ($isQuoteNode(node)) {
    const inline: DocPart[] = [];
    appendInlineParts(node, inline);
    return prefixParts(inline, '> ', '> ');
  }
  if ($isCodeNode(node)) return codeParts(node);
  if ($isListNode(node)) return listParts(node, 0);
  if ($isElementNode(node)) {
    const inline: DocPart[] = [];
    appendInlineParts(node, inline);
    return inline;
  }
  if ($isReferenceNode(node)) return [{ kind: 'reference', reference: node.reference() }];
  return [textPart(node.getTextContent())];
}

function appendTextSegments(
  segments: ComposerDocument['segments'],
  text: string,
): void {
  if (!text) return;
  const previous = segments[segments.length - 1];
  if (previous?.type === 'text') previous.text += text;
  else segments.push({ type: 'text', text });
}

// Serializes the editor tree back to literal markdown so text segments carry
// the exact syntax the user typed (`# `, `- `, `**bold**`). Reference chips
// keep splitting text segments at their position, exactly as before.
export function readDocument(): ComposerDocument {
  const parts: DocPart[] = [];
  const children = $getRoot().getChildren();
  children.forEach((child, index) => {
    if (index > 0) parts.push(textPart('\n\n'));
    parts.push(...blockParts(child));
  });
  const segments: ComposerDocument['segments'] = [];
  for (const part of parts) {
    if (part.kind === 'reference') segments.push(part.reference);
    else appendTextSegments(segments, part.text);
  }
  return normalizeComposerDocument({ version: 1, segments }) ?? { version: 1, segments: [] };
}

// The deepest trailing node that can hold inline content (where a restored
// chip belongs). Code blocks are excluded: chips there would corrupt the fence
// on the next export, so they fall back to a fresh paragraph instead.
export function $trailingInlineContainer(): ElementNode | null {
  let node: LexicalNode | null = $getRoot().getLastChild();
  while (node) {
    if ($isListNode(node)) {
      node = node.getLastChild();
      continue;
    }
    if ($isQuoteNode(node)) return node;
    if ($isParagraphNode(node) || $isHeadingNode(node) || $isListItemNode(node)) return node;
    return null;
  }
  return null;
}

export function writeDocument(documentValue: ComposerDocument): void {
  const root = $getRoot();
  root.clear();
  // True while the trailing block may still accept inline content: a chip or a
  // text segment without a leading newline continues it. Block separators live
  // inside text segments (`\n\n`), so a leading or trailing newline closes it.
  let openContainer = false;
  for (const segment of documentValue.segments) {
    if (segment.type === 'reference') {
      let target = openContainer ? $trailingInlineContainer() : null;
      if (!target) {
        target = $createParagraphNode();
        root.append(target);
      }
      target.append($createReferenceNode(segment));
      openContainer = true;
      continue;
    }
    const target = openContainer && !segment.text.startsWith('\n')
      ? $trailingInlineContainer()
      : null;
    // Markdown parsing drops whitespace-only runs, but a run between chips
    // (or the caret space after one) is part of the structured draft.
    if (/^[ \t]+$/.test(segment.text)) {
      const container = target ?? $createParagraphNode();
      if (!target) root.append(container);
      container.append($createTextNode(segment.text));
      openContainer = true;
      continue;
    }
    const nodes = $generateNodesFromMarkdownString(segment.text, DOCUMENT_MARKDOWN);
    nodes.forEach((node, index) => {
      if (index === 0 && target && $isParagraphNode(node)) {
        target.append(...node.getChildren());
      } else {
        root.append(node);
      }
    });
    openContainer = segment.text.length > 0
      && !segment.text.startsWith('\n')
      && !segment.text.endsWith('\n');
  }
  if (root.getChildrenSize() === 0) root.append($createParagraphNode());
}

export const documentFormat: EditorFormat<ComposerDocument> = { transformers: DOCUMENT_MARKDOWN, read: readDocument, write: writeDocument };

export const markdownFormat: EditorFormat<string> = {
  transformers: MESSAGE_MARKDOWN,
  read: () => $convertToMarkdownString(MESSAGE_MARKDOWN, undefined, true),
  write: value => {
    const root = $getRoot();
    if (!value) {
      root.clear().append($createParagraphNode());
      return;
    }
    $convertFromMarkdownString(value, MESSAGE_MARKDOWN, undefined, true);
  },
};
