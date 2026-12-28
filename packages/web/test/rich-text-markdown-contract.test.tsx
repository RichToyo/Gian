import { createRef } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { MarkdownText } from '@gian/chat-ui';
import { $createRangeSelection, $getRoot, $isTextNode, $setSelection, UNDO_COMMAND, type LexicalEditor } from 'lexical';
import { RichTextBox, type RichTextBoxHandle } from '../src/im-composer/RichTextBox.js';

async function mount(value: string) {
  const ref = createRef<RichTextBoxHandle>();
  const onChange = vi.fn<(markdown: string) => void>();
  const onSubmit = vi.fn();
  const view = render(
    <RichTextBox ref={ref} value={value} onChange={onChange} onSubmit={onSubmit} onPaste={() => false} placeholder="Message" testId="contract" />,
  );
  const input = screen.getByTestId('contract-input');
  await waitFor(() => expect(input.textContent).not.toBe(''));
  return { ref, onChange, onSubmit, view, input };
}

function latest(onChange: ReturnType<typeof vi.fn<(markdown: string) => void>>): string {
  return onChange.mock.lastCall?.[0] ?? '';
}

async function append(ref: React.RefObject<RichTextBoxHandle | null>, text = '!') {
  await act(async () => { ref.current?.insertText(text); });
}

function selectText(input: HTMLElement, text: string, collapsed = false) {
  const editor = (input as HTMLElement & { __lexicalEditor: LexicalEditor }).__lexicalEditor;
  editor.update(() => {
    const node = $getRoot().getAllTextNodes().find(candidate => candidate.getTextContent().includes(text));
    if (!node || !$isTextNode(node)) throw new Error(`Text not found: ${text}`);
    const offset = node.getTextContent().indexOf(text);
    const selection = $createRangeSelection();
    const collapsedOffset = offset + text.length;
    selection.anchor.set(node.getKey(), collapsed ? collapsedOffset : offset, 'text');
    selection.focus.set(node.getKey(), collapsed ? collapsedOffset : offset + text.length, 'text');
    $setSelection(selection);
  }, { discrete: true });
}

describe('Lexical Markdown round-trip contract', () => {
  it.each([undefined, 'https://example.org/avatar.png'])('renders and selects a remote Slack bot with avatar %s', async avatarUrl => {
    const ref = createRef<RichTextBoxHandle>();
    const onChange = vi.fn<(markdown: string) => void>();
    const onPick = vi.fn();
    const onSubmit = vi.fn();
    const remote = { environmentId: 'slack', environmentName: 'Slack', remoteBotId: 'slack_U_REMOTE', connected: true };
    render(<RichTextBox ref={ref} value="" onChange={onChange} onSubmit={onSubmit} onPaste={() => false}
      placeholder="Message" testId="channel" onPick={onPick}
      mentionBots={[{ kind: 'bot', name: 'Remote Helper', id: remote.remoteBotId, remote, avatarUrl }]} />);
    await append(ref, 'Hey @');
    const option = await screen.findByRole('option');
    expect(option.querySelector('.suggest-title')).toHaveTextContent(/^Remote Helper$/);
    expect(option).toHaveTextContent('Slack');
    if (avatarUrl) {
      const image = option.querySelector('img');
      expect(image).toHaveAttribute('src', avatarUrl);
      fireEvent.error(image!);
    }
    expect(option.querySelector('img')).toBeNull();
    expect(option.querySelector('.id8')).toHaveTextContent('R');
    await append(ref, 'Rem');
    fireEvent.keyDown(screen.getByTestId('channel-input'), { key: 'Enter' });
    await waitFor(() => expect(onPick).toHaveBeenCalledWith('slack_U_REMOTE', 'Remote Helper'));
    expect(latest(onChange).trim()).toBe('Hey @Remote Helper');
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('preserves a single newline through export and IM rendering', async () => {
    const { ref, onChange } = await mount('first\nsecond');
    await append(ref);
    await waitFor(() => expect(latest(onChange)).toBe('first\nsecond!'));
    const { container } = render(<MarkdownText softBreaks>{latest(onChange)}</MarkdownText>);
    expect(container.querySelectorAll('br')).toHaveLength(1);
  });

  it('preserves intentional blank lines through export', async () => {
    const { ref, onChange } = await mount('first\n\n\nfourth');
    await append(ref);
    await waitFor(() => expect(latest(onChange)).toBe('first\n\n\nfourth!'));
  });

  it.each(['1. one\n2. two', '- one\n- two'])('submits on Enter and splits a list on Shift+Enter: %s', async source => {
    const first = await mount(source);
    selectText(first.input, 'one', true);
    fireEvent.keyDown(first.input, { key: 'Enter' });
    await waitFor(() => expect(first.onSubmit).toHaveBeenCalledTimes(1));
    first.view.unmount();

    const second = await mount(source);
    selectText(second.input, 'one', true);
    fireEvent.keyDown(second.input, { key: 'Enter', shiftKey: true });
    await waitFor(() => expect(second.input.querySelectorAll('li')).toHaveLength(3));
    expect(second.onSubmit).not.toHaveBeenCalled();

    fireEvent.keyDown(second.input, { key: 'Enter', shiftKey: true });
    await waitFor(() => expect(second.input.querySelectorAll('li')).toHaveLength(2));
    expect(second.input.querySelector('p')).not.toBeNull();
  });

  it('keeps Enter in a code block and submits with a modifier', async () => {
    const source = '```js\nconst one = 1;\n```';
    const { input, onSubmit, onChange } = await mount(source);
    selectText(input, 'const one = 1;', true);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSubmit).not.toHaveBeenCalled();
    await waitFor(() => expect(latest(onChange)).toContain('const one = 1;\n'));
    fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true });
    expect(onSubmit).toHaveBeenCalledTimes(1);

    const { container } = render(<MarkdownText softBreaks>{'```js\none\ntwo\n```'}</MarkdownText>);
    expect(container.querySelector('pre br')).toBeNull();
  });

  it('never submits during IME composition', async () => {
    const { input, onSubmit } = await mount('draft');
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('round-trips inline formats, links, and blockquotes', async () => {
    const source = '**bold** *italic* ~~strike~~ `code` [link](https://example.com)\n\n> quote';
    const { ref, onChange } = await mount(source);
    await append(ref);
    await waitFor(() => expect(latest(onChange)).toBe(source.replace('quote', 'quote!')));
    const { container } = render(<MarkdownText softBreaks>{latest(onChange)}</MarkdownText>);
    expect(container.querySelector('strong')?.textContent).toBe('bold');
    expect(container.querySelector('em')?.textContent).toBe('italic');
    expect(container.querySelector('del')?.textContent).toBe('strike');
    expect(container.querySelector('code')?.textContent).toBe('code');
    expect(container.querySelector('a')?.textContent).toBe('link');
    expect(container.querySelector('blockquote')?.textContent).toBe('quote!');
  });
});

describe('clear formatting', () => {
  it('clears only the expanded selection', async () => {
    const { ref, input, onChange } = await mount('**bold** plain *italic*');
    selectText(input, 'bold');
    await act(async () => { ref.current?.format('clear'); });
    await waitFor(() => expect(latest(onChange)).toBe('bold plain *italic*'));
    expect(input.querySelector('strong')).toBeNull();
    expect(input.querySelector('em')?.textContent).toBe('italic');
  });

  it('clears the whole editor at a collapsed caret and undoes in one step', async () => {
    const source = '**bold** [link](https://example.com)\n\n- item\n\n> quote\n\n```\ncode\nnext\n```';
    const { ref, input } = await mount(source);
    selectText(input, 'bold', true);
    await act(async () => { ref.current?.format('clear'); });
    await waitFor(() => {
      expect(input.querySelector('strong, a, ul, ol, blockquote, pre, code')).toBeNull();
    });
    expect(input.textContent).toContain('bold link');
    expect(input.textContent).toContain('item');
    expect(input.textContent).toContain('quote');
    expect(input.textContent).toContain('code\nnext');

    const editor = (input as HTMLElement & { __lexicalEditor: LexicalEditor }).__lexicalEditor;
    await act(async () => { editor.dispatchCommand(UNDO_COMMAND, undefined); });
    await waitFor(() => {
      expect(input.querySelector('strong')).not.toBeNull();
      expect(input.querySelector('a')).not.toBeNull();
      expect(input.querySelector('ul')).not.toBeNull();
      expect(input.querySelector('blockquote')).not.toBeNull();
      expect(input.querySelector('.composer-md-codeblock')).not.toBeNull();
    });
  });
});
