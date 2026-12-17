import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { LinkBehaviorContext, MarkdownText, type LinkBehavior } from '@gian/chat-ui';

function renderMessage(text: string) {
  const openWebUrl = vi.fn();
  const openFile = vi.fn();
  const behavior: LinkBehavior = { openWebUrl, openFile };
  const view = render(
    <LinkBehaviorContext.Provider value={behavior}>
      <div className="cv-bd msg-text md"><MarkdownText>{text}</MarkdownText></div>
    </LinkBehaviorContext.Provider>,
  );
  return { ...view, openWebUrl, openFile };
}

describe('IM Markdown URL and file links', () => {
  it.each([
    ['https://example.com/docs。', 'https://example.com/docs', '。'],
    ['https://example.com/docs，', 'https://example.com/docs', '，'],
    ['(https://example.com/docs).', 'https://example.com/docs', ').'],
    ['https://example.com/docs];', 'https://example.com/docs', '];'],
  ])('linkifies a bare web URL and excludes trailing punctuation', (text, url, punctuation) => {
    const { container, openWebUrl } = renderMessage(text);
    const link = screen.getByRole('link');
    expect(link.textContent).toContain(url);
    expect(container.textContent?.endsWith(punctuation)).toBe(true);
    expect(fireEvent.click(link)).toBe(false);
    expect(openWebUrl).toHaveBeenCalledWith(url, false);
  });

  it('routes Markdown web and file links through their safe openers', () => {
    const { openWebUrl, openFile } = renderMessage('[site](https://example.com) [report](file:///Users/richlogic/report.html)');
    expect(fireEvent.click(screen.getByText('site'))).toBe(false);
    expect(openWebUrl).toHaveBeenCalledWith('https://example.com', false);
    expect(fireEvent.click(screen.getByText('report'))).toBe(false);
    expect(openFile).toHaveBeenCalledWith('/Users/richlogic/report.html', undefined);
  });

  it('opens the reported file URI and decodes encoded spaces', () => {
    const notes = '/Users/richlogic/.gian/bots/0b80624e-7da3-4583-b988-ff53a8cc4633/memory/notes/b9-integration.md';
    const spaced = '/Users/richlogic/Library/Application Support/Gian/release notes.md';
    const { openFile } = renderMessage(`[b9-integration.md](file://${notes}) [release notes](file://${spaced.replaceAll(' ', '%20')})`);

    fireEvent.click(screen.getByText('b9-integration.md'));
    expect(openFile).toHaveBeenCalledWith(notes, undefined);
    fireEvent.click(screen.getByText('release notes'));
    expect(openFile).toHaveBeenCalledWith(spaced, undefined);
  });

  it('linkifies bare web, file, and mailto URLs inside inline code', () => {
    const { openWebUrl, openFile } = renderMessage('`https://example.com` `file:///Users/richlogic/report.html` `mailto:dev@example.com`');
    const web = screen.getByText('https://example.com');
    expect(web.closest('code')).toBeTruthy();
    fireEvent.click(web);
    expect(openWebUrl).toHaveBeenCalledWith('https://example.com', false);
    const file = screen.getByText('file:///Users/richlogic/report.html');
    expect(file.closest('code')).toBeTruthy();
    fireEvent.click(file);
    expect(openFile).toHaveBeenCalledWith('/Users/richlogic/report.html', undefined);
    expect(screen.getByText('mailto:dev@example.com').getAttribute('href')).toBe('mailto:dev@example.com');
  });

  it('keeps an absolute path clickable inside inline code', () => {
    const path = '/Users/richlogic/.gian/bots/243a324b-0146-480c-8ee7-48a5c32b34d3/home/docs/tabbit-pa-push-backend-rfc-v2.html';
    const { openFile } = renderMessage(`Open \`${path}\`.`);
    const link = screen.getByText(path);
    expect(link.closest('code')).toBeTruthy();
    expect(link.getAttribute('title')).toContain(path);
    fireEvent.click(link);
    expect(openFile).toHaveBeenCalledWith(path, undefined);
  });

  it('opens a home-relative inline-code path at its line', () => {
    const { openFile } = renderMessage('`~/foo/bar.md:12`');
    fireEvent.click(screen.getByText('~/foo/bar.md:12'));
    expect(openFile).toHaveBeenCalledWith('~/foo/bar.md', 12);
  });

  it('linkifies a plain-text absolute path with line and column', () => {
    const { openFile } = renderMessage('See /tmp/report.md:12:4, please');
    fireEvent.click(screen.getByText('/tmp/report.md:12:4'));
    expect(openFile).toHaveBeenCalledWith('/tmp/report.md', 12);
    expect(screen.getByText(/please/).textContent).toContain(', please');
  });

  it('linkifies Windows paths', () => {
    const { openFile } = renderMessage(String.raw`Open C:\work\report.md:8 now`);
    fireEvent.click(screen.getByText(String.raw`C:\work\report.md:8`));
    expect(openFile).toHaveBeenCalledWith(String.raw`C:\work\report.md`, 8);
  });

  it.each(['DM/channel', 'DM/café', 'a/b', '0/5'])('does not linkify short relative text: %s', text => {
    const { container } = renderMessage(text);
    expect(container.querySelector('a')).toBeNull();
    expect(container.textContent).toContain(text);
  });

  it('does not linkify paths or URLs inside fenced code', () => {
    const { container } = renderMessage('```\n/Users/foo/bar.ts https://example.com\n```');
    expect(container.querySelector('pre a')).toBeNull();
    expect(container.querySelector('a')).toBeNull();
  });

  it.each(['javascript:alert(1)', 'data:text/html,hello', 'vbscript:msgbox(1)'])('does not turn unsafe schemes into links: %s', scheme => {
    const { container, openWebUrl, openFile } = renderMessage(`[click](${scheme}) ${scheme}`);
    expect(container.querySelector('a')).toBeNull();
    expect(container.textContent).toContain('click');
    expect(openWebUrl).not.toHaveBeenCalled();
    expect(openFile).not.toHaveBeenCalled();
  });
});
