import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { MarkdownText } from '../src/markdown.js';

describe('MarkdownText softBreaks', () => {
  it('keeps the default single-newline folding unchanged', () => {
    const { container } = render(<MarkdownText>{'first\nsecond'}</MarkdownText>);
    expect(container.querySelector('br')).toBeNull();
    expect(container.querySelector('p')?.textContent).toBe('first\nsecond');
  });

  it('renders single newlines and CRLF newlines as breaks', () => {
    const { container } = render(<MarkdownText softBreaks>{'first\nsecond\r\nthird'}</MarkdownText>);
    expect(container.querySelectorAll('br')).toHaveLength(2);
    expect(container.querySelector('p')?.textContent).toBe('firstsecondthird');
  });

  it('supports paragraphs, list items, and blockquotes without empty edge text', () => {
    const source = 'first\n\n- one\n  continued\n\n> quoted\n> next';
    const { container } = render(<MarkdownText softBreaks>{source}</MarkdownText>);
    expect(container.querySelectorAll('br')).toHaveLength(2);
    expect(container.querySelector('li')?.textContent).toBe('onecontinued');
    expect(container.querySelector('blockquote')?.textContent).toBe('quotednext');
  });

  it('preserves paragraph boundaries for intentional blank lines', () => {
    const { container } = render(<MarkdownText softBreaks>{'one\n\n\ntwo'}</MarkdownText>);
    expect(container.querySelectorAll('p')).toHaveLength(2);
    expect(container.querySelectorAll('br')).toHaveLength(0);
  });

  it('does not alter code, inline code, tables, math, HTML, or existing breaks', () => {
    const source = [
      '```js', 'const a = 1;', 'const b = 2;', '```', '',
      'Use `a\nb` and $x\n+y$.', '',
      '| a | b |', '| --- | --- |', '| 1 | 2 |', '',
      '<span>raw</span>', '',
      'hard  ', 'break',
    ].join('\n');
    const { container } = render(<MarkdownText softBreaks>{source}</MarkdownText>);
    expect(container.querySelector('pre br')).toBeNull();
    expect(container.querySelector('p code br')).toBeNull();
    expect(container.querySelector('table br')).toBeNull();
    expect(container.querySelector('.katex br')).toBeNull();
    expect(container.querySelectorAll('p > br')).toHaveLength(1);
  });
});
