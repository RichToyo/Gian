// v0.8.4 WS-B1: IM @mention styling. Presentation only: the words and the
// mentioned IDs a send carries are unchanged.
//  - mentions.ts finds `@displayName` / `@handle` spans (boundaries, case,
//    longest label, never inside code or an address);
//  - sent messages draw them as pills (a mention of you is stronger);
//  - the rich composer highlights the picked `@Name`s from a layer behind
//    the words, without touching the editor's text, caret or history.
import { createRef } from 'react';
import { act, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { $getRoot, UNDO_COMMAND, type LexicalEditor } from 'lexical';
import { markdownMentionSlots, mentionRanges, mentionSlotToken, mentionTargets, splitMentions, type MentionTarget } from '../src/conversations/mentions.js';
import { MentionMarkdown, MentionTargetsContext } from '../src/conversations/MentionText.js';
import { RichTextBox, type RichTextBoxHandle } from '../src/im-composer/RichTextBox.js';

const MEMBERS = [
  { kind: 'owner' as const, id: 'owner', name: 'Sam Owner' },
  { kind: 'bot' as const, id: 'inbox', name: 'Inbox' },
  { kind: 'bot' as const, id: 'bot_review', name: 'Review' },
  { kind: 'bot' as const, id: 'release-bot', name: 'Release bot' },
  { kind: 'bot' as const, id: 'release', name: 'Release' },
];
const targets = mentionTargets(MEMBERS, 'You');
const mentioned = (text: string) => splitMentions(text, targets).filter(part => part.kind === 'mention').map(part => [part.text, part.target.id]);

describe('finding mentions', () => {
  it('finds display names and handles, without regard to case', () => {
    expect(mentioned('@Inbox and @inbox, then @review and @bot_review.')).toEqual([
      ['@Inbox', 'inbox'], ['@inbox', 'inbox'], ['@review', 'bot_review'], ['@bot_review', 'bot_review'],
    ]);
  });

  it('prefers the longest label: @Release bot is not @Release', () => {
    expect(mentioned('ask @Release bot, not @Release')).toEqual([['@Release bot', 'release-bot'], ['@Release', 'release']]);
    expect(mentioned('@release-bot ships')).toEqual([['@release-bot', 'release-bot']]);
  });

  it('marks you: @You, your name and your handle', () => {
    const self = splitMentions('@You and @Sam Owner and @owner', targets).filter(part => part.kind === 'mention');
    expect(self.map(part => [part.text, part.target.self])).toEqual([['@You', true], ['@Sam Owner', true], ['@owner', true]]);
    expect(mentionTargets([], 'You')).toEqual([{ id: 'owner', kind: 'owner', name: 'You', labels: ['You'], self: true }]);
  });

  it('needs a boundary on both sides: no addresses, paths or longer words', () => {
    expect(mentioned('ask team@inbox first')).toEqual([]);
    expect(mentioned('see https://example.test/@Inbox/42 and ./@Inbox')).toEqual([]);
    expect(mentioned('@Inboxes and @Reviewer are someone else')).toEqual([]);
    expect(mentioned('(@Inbox) "@Review": *@Inbox*')).toEqual([['@Inbox', 'inbox'], ['@Review', 'bot_review'], ['@Inbox', 'inbox']]);
  });

  it('gives the offsets of each mention', () => {
    expect(mentionRanges('hi @Inbox!', targets).map(({ start, end }) => [start, end])).toEqual([[3, 9]]);
    expect(splitMentions('no one', targets)).toEqual([{ kind: 'text', text: 'no one' }]);
    expect(splitMentions('', targets)).toEqual([]);
  });
});

describe('mentions in Markdown', () => {
  it('replaces mentions outside code with inline slot tokens, in order', () => {
    const { source, mentions } = markdownMentionSlots('**@Inbox** please\n- ask @Review\n> @You', targets);
    expect(source).toBe(`**${mentionSlotToken(0)}** please\n- ask ${mentionSlotToken(1)}\n> ${mentionSlotToken(2)}`);
    expect(mentions.map(mention => mention.text)).toEqual(['@Inbox', '@Review', '@You']);
  });

  it('leaves code spans, fenced and indented code alone', () => {
    const markdown = 'run `@Inbox` then ``a `@Inbox` b`` and @Inbox\n```\n@Inbox in a fence\n```\n\n    @Inbox indented\n\n~~~js\n@Review\n~~~\nafter @Review';
    const { source, mentions } = markdownMentionSlots(markdown, targets);
    expect(mentions.map(mention => mention.text)).toEqual(['@Inbox', '@Review']);
    expect(source).toContain('run `@Inbox` then ``a `@Inbox` b`` and ');
    expect(source).toContain('```\n@Inbox in a fence\n```');
    expect(source).toContain('    @Inbox indented');
    expect(source).toContain('~~~js\n@Review\n~~~');
    expect(source.endsWith(`after ${mentionSlotToken(1)}`)).toBe(true);
  });

  it('keeps an unmatched backtick literal and finds the mention after it', () => {
    expect(markdownMentionSlots('a ` b @Inbox', targets).mentions.map(mention => mention.text)).toEqual(['@Inbox']);
  });

  it('changes nothing without targets or mentions', () => {
    expect(markdownMentionSlots('@Inbox', [])).toEqual({ source: '@Inbox', mentions: [] });
    expect(markdownMentionSlots('plain words', targets)).toEqual({ source: 'plain words', mentions: [] });
  });
});

function body(text: string, list: readonly MentionTarget[] = targets) {
  return render(
    <MentionTargetsContext.Provider value={list}>
      <div className="cv-bd msg-text md" data-testid="body"><MentionMarkdown softBreaks text={text} /></div>
    </MentionTargetsContext.Provider>,
  );
}

describe('sent messages', () => {
  it('draws @displayName and @handle as pills, keeping the Markdown around them', () => {
    body('**Ship it** @Inbox\n- then @review checks\n- `@Inbox` stays code');
    const pills = screen.getAllByTestId('mention-pill');
    expect(pills.map(pill => pill.textContent)).toEqual(['@Inbox', '@review']);
    expect(pills.every(pill => pill.className === 'cv-mention' && pill.dataset.kind === 'bot' && !pill.dataset.self)).toBe(true);
    expect(pills[0]!.dataset.tip).toBe('@Inbox');
    expect(pills[1]!.dataset.tip).toBe('@Review');
    const root = screen.getByTestId('body');
    expect(root.querySelector('strong')?.textContent).toBe('Ship it');
    expect(root.querySelectorAll('li')).toHaveLength(2);
    expect(root.querySelector('li')?.contains(pills[1]!)).toBe(true);
    expect(root.querySelector('code')?.textContent).toBe('@Inbox');
    // Nothing private-use leaks into the text.
    expect(root.textContent!.includes(String.fromCharCode(0xe000))).toBe(false);
  });

  it('marks a mention of you as self', () => {
    body('@You the runner is back');
    const pill = screen.getByTestId('mention-pill');
    expect(pill).toHaveAttribute('data-self', 'true');
    expect(pill).toHaveAttribute('data-kind', 'owner');
    expect(pill.textContent).toBe('@You');
  });

  it('renders plain Markdown when nothing is mentioned', () => {
    body('just @someone we do not know');
    expect(screen.queryByTestId('mention-pill')).toBeNull();
    expect(screen.getByTestId('body').textContent).toBe('just @someone we do not know');
  });

  it('styles the pills from the skin mention tokens', async () => {
    const { readFileSync } = await import('node:fs');
    const css = readFileSync('src/styles/message-row.css', 'utf8');
    expect(css).toMatch(/\.cv-mention \{[^}]*background: var\(--mention-pill-bg\);[^}]*color: var\(--mention-pill-fg\)/);
    expect(css).toMatch(/\.cv-mention\[data-self="true"\] \{[^}]*font-weight: 700/);
    const composer = readFileSync('src/components/composer/composer.css', 'utf8');
    expect(composer).toMatch(/\.composer-mention-mark \{[^}]*background: var\(--mention-pill-bg\)/);
    expect(composer).toMatch(/::highlight\(composer-mention\) \{ color: var\(--mention-pill-fg\); \}/);
  });
});

describe('the composer highlight', () => {
  // jsdom has no layout: each range reports one 40×18 box at its text offset.
  const rects = vi.fn(function (this: Range) {
    return [{ left: this.startOffset * 8, top: 4, width: 40, height: 18, right: 0, bottom: 0, x: 0, y: 0, toJSON() {} }] as unknown as DOMRectList;
  });
  afterEach(() => {
    delete (Range.prototype as { getClientRects?: unknown }).getClientRects;
    rects.mockClear();
  });

  async function mount(value: string, names: readonly string[]) {
    (Range.prototype as { getClientRects?: unknown }).getClientRects = rects;
    const ref = createRef<RichTextBoxHandle>();
    const onChange = vi.fn<(markdown: string) => void>();
    const props = { onSubmit: vi.fn(), onPaste: () => false, placeholder: 'Message', testId: 'mc' };
    const view = render(<RichTextBox ref={ref} value={value} onChange={onChange} mentionNames={names} {...props} />);
    const input = screen.getByTestId('mc-input');
    await waitFor(() => expect(input.textContent).not.toBe(''));
    const editor = (input as HTMLElement & { __lexicalEditor: LexicalEditor }).__lexicalEditor;
    return { ref, onChange, view, input, editor, rerender: (next: readonly string[]) => view.rerender(<RichTextBox ref={ref} value={value} onChange={onChange} mentionNames={next} {...props} />) };
  }
  const marks = () => [...document.querySelectorAll<HTMLElement>('.composer-mention-mark')];

  it('draws one pill per picked @Name, behind the words, and leaves the text alone', async () => {
    const { input, onChange } = await mount('@Inbox please ask @Review, not `@Inbox`', ['Inbox', 'Review']);
    const layer = await screen.findByTestId('composer-mention-layer');
    await waitFor(() => expect(marks()).toHaveLength(2));
    expect(layer).toHaveAttribute('aria-hidden');
    // The layer sits beside the editable box, never inside it.
    expect(input.contains(layer)).toBe(false);
    expect(input.querySelector('.composer-mention-mark, .cv-mention')).toBeNull();
    expect(input.textContent).toBe('@Inbox please ask @Review, not @Inbox');
    expect(marks()[0]!.style.width).toBe('40px');
    expect(onChange).not.toHaveBeenCalled();
  });

  it('follows the words: deleting the @Name drops its pill, undo brings it back', async () => {
    const { editor } = await mount('@Inbox please', ['Inbox']);
    await waitFor(() => expect(marks()).toHaveLength(1));
    await act(async () => {
      editor.update(() => { $getRoot().getAllTextNodes()[0]!.setTextContent('Inbox please'); }, { discrete: true });
    });
    await waitFor(() => expect(marks()).toHaveLength(0));
    await act(async () => { editor.dispatchCommand(UNDO_COMMAND, undefined); });
    await waitFor(() => expect(marks()).toHaveLength(1));
  });

  it('highlights only picks, and nothing without them', async () => {
    const { rerender } = await mount('@Inbox and @Review', ['Review']);
    await waitFor(() => expect(marks()).toHaveLength(1));
    rerender([]);
    await waitFor(() => expect(screen.queryByTestId('composer-mention-layer')).toBeNull());
  });

  it('paints the text colour through the CSS Custom Highlight API when there is one', async () => {
    const registry = new Map<string, unknown>();
    class FakeHighlight { ranges: Range[]; constructor(...ranges: Range[]) { this.ranges = ranges; } }
    vi.stubGlobal('CSS', { highlights: registry });
    vi.stubGlobal('Highlight', FakeHighlight);
    try {
      const { view } = await mount('@Inbox and @Review', ['Inbox', 'Review']);
      await waitFor(() => expect((registry.get('composer-mention') as FakeHighlight | undefined)?.ranges).toHaveLength(2));
      view.unmount();
      expect(registry.has('composer-mention')).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
