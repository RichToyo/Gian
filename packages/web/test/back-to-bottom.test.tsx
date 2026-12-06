// Nothing sits above the composer (owner 2026-12-03): scrolled up, a button
// floats back to the latest message, and says so when new messages arrive.
import { describe, expect, it } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useRef } from 'react';
import { LocaleProvider } from '../src/i18n/index.js';
import { BackToBottom } from '../src/components/BackToBottom.js';

function Harness({ contentKey }: { contentKey: string }) {
  const ref = useRef<HTMLDivElement | null>(null);
  return (
    <LocaleProvider locale="en">
      <div
        data-testid="scroller"
        ref={node => {
          ref.current = node;
          if (!node) return;
          Object.defineProperty(node, 'scrollHeight', { configurable: true, value: 2000 });
          Object.defineProperty(node, 'clientHeight', { configurable: true, value: 500 });
        }}
      />
      <BackToBottom scrollRef={ref} contentKey={contentKey} />
    </LocaleProvider>
  );
}

describe('BackToBottom', () => {
  it('shows while scrolled up, says when new messages arrive, and hides at the bottom', async () => {
    const { rerender } = render(<Harness contentKey="1" />);
    const button = screen.getByTestId('back-to-bottom');
    await waitFor(() => expect(button).toHaveClass('shown'));
    expect(button).toHaveAccessibleName('Back to the latest message');

    rerender(<Harness contentKey="2" />);
    await waitFor(() => expect(button).toHaveClass('fresh'));
    expect(button).toHaveTextContent('New messages');

    const scroller = screen.getByTestId('scroller');
    let scrolledTo: number | undefined;
    scroller.scrollTo = ((options: ScrollToOptions) => { scrolledTo = options.top; }) as typeof scroller.scrollTo;
    fireEvent.click(button);
    expect(scrolledTo).toBe(2000);

    act(() => {
      scroller.scrollTop = 1450;
      fireEvent.scroll(scroller);
    });
    await waitFor(() => expect(button).not.toHaveClass('shown'));
    expect(button).not.toHaveClass('fresh');
    expect(button).toHaveAttribute('tabindex', '-1');
  });
});
