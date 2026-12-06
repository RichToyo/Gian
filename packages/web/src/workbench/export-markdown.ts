import type { TranscriptItem } from '../types.js';

/** A conversation as Markdown: its title, then each message under who said
 *  it. Tool activity and status lines stay out. */
export function conversationMarkdown(
  conversation: { name: string | null; agentName?: string | null },
  items: readonly TranscriptItem[],
  labels: { untitled: string; you: string; agent: string },
): string {
  const lines: string[] = [`# ${conversation.name || labels.untitled}`, ''];
  for (const item of items) {
    if (item.kind !== 'user' && item.kind !== 'assistant') continue;
    const text = item.text.trim();
    if (!text) continue;
    const who = item.kind === 'user' ? labels.you : (conversation.agentName || labels.agent);
    lines.push(`**${who}**`, '', text, '');
  }
  return `${lines.join('\n').trimEnd()}\n`;
}

/** A file name for the export: the title, filesystem-safe. */
export function markdownFileName(name: string | null, fallback: string): string {
  const base = (name || fallback).replace(/[\\/:*?"<>|\n\r\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
  return `${base || fallback}.md`;
}

/** Save text as a download (the browser's or the desktop app's). */
export function downloadText(fileName: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/markdown;charset=utf-8' }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
}
