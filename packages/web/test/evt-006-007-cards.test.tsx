// Coverage for traceability rows (component rendering dimension):
//   EVT-006 — Codex reasoning must default to a collapsed row with
//             summary/full label and line count. (P1 redesign 2026-08-08:
//             the `.evt.thinking` card became a `.trow` row with an
//             in-place `.trow-detail` expansion.)
//   (EVT-007, the plan, is in the status panel: session-context.test.tsx and
//   the status tests.)
//
// The reducer side is already pinned by
// `evt-006-007-008-reducers.test.ts`. This file closes the rendering
// dimension so the matrix rows can leave GAP.

import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ApprovalItem, ReasoningItem, TranscriptItem } from '../src/types.js';
import { ReasoningCard } from '../src/transcript/items.js';

function reasoningItem(overrides: Partial<ReasoningItem> = {}): ReasoningItem {
  return {
    kind: 'reasoning',
    id: 'r-1',
    text: 'first line\nsecond line\nthird line',
    variant: 'full',
    ts: 0,
    turn: 1,
    ...overrides,
  };
}

function planApproval(overrides: Partial<ApprovalItem> = {}): ApprovalItem {
  return {
    kind: 'approval',
    id: 'env-1',
    approvalId: 'appr-plan',
    title: 'Plan ready for review',
    reason: '',
    cmd: '1. Inspect\n2. Edit\n3. Test',
    risk: 'low',
    status: 'pending',
    category: 'exit_plan_mode',
    scopeOptions: ['once'],
    planActions: ['accept_with_auto', 'accept_with_ask', 'keep_planning'],
    ts: 0,
    turn: 1,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// EVT-006 — ReasoningCard render
// ---------------------------------------------------------------------------

describe('EVT-006: ReasoningCard component', () => {
  it('renders a collapsed .trow row that is closed by default', () => {
    const { container } = render(<ReasoningCard item={reasoningItem()} />);
    const row = screen.getByText('Reasoning').closest('.trow');
    expect(row).toBeInTheDocument();
    expect(row).toHaveClass('expandable');
    expect(row).not.toHaveClass('open');
    expect(container.querySelector('.trow-detail')).toBeNull();
  });

  it('EVT-006: variant=full carries the "Reasoning" label; summary carries "Reasoning summary"', () => {
    const { rerender } = render(<ReasoningCard item={reasoningItem({ variant: 'full' })} />);
    expect(screen.getByText('Reasoning')).toBeInTheDocument();

    rerender(<ReasoningCard item={reasoningItem({ variant: 'summary' })} />);
    expect(screen.getByText('Reasoning summary')).toBeInTheDocument();
  });

  it('EVT-006: data-variant attribute encodes the variant for CSS styling', () => {
    const { rerender } = render(<ReasoningCard item={reasoningItem({ variant: 'full' })} />);
    expect(screen.getByText('Reasoning').closest('.trow')).toHaveAttribute('data-variant', 'full');

    rerender(<ReasoningCard item={reasoningItem({ variant: 'summary' })} />);
    expect(screen.getByText('Reasoning summary').closest('.trow')).toHaveAttribute('data-variant', 'summary');
  });

  it('EVT-006: surfaces a line count in the right meta', () => {
    render(<ReasoningCard item={reasoningItem({ text: 'a\nb\nc\nd' })} />);
    expect(screen.getByText('4 lines')).toBeInTheDocument();
  });

  it('EVT-006: empty text renders as "0 lines" — singular/plural respected', () => {
    render(<ReasoningCard item={reasoningItem({ text: '' })} />);
    expect(screen.getByText('0 lines')).toBeInTheDocument();
  });

  it('EVT-006: single-line content uses singular "line"', () => {
    render(<ReasoningCard item={reasoningItem({ text: 'just one' })} />);
    expect(screen.getByText('1 line')).toBeInTheDocument();
  });

  it('EVT-006: clicking the row expands the trace in place; clicking again collapses', async () => {
    const user = userEvent.setup();
    const { container } = render(<ReasoningCard item={reasoningItem()} />);
    const row = screen.getByText('Reasoning').closest('.trow') as HTMLElement;
    expect(row).not.toHaveClass('open');
    expect(container.querySelector('.trow-detail')).toBeNull();
    await user.click(row);
    expect(row).toHaveClass('open');
    expect(container.querySelector('.trow-detail')?.textContent).toContain('first line');
    await user.click(row);
    expect(row).not.toHaveClass('open');
  });

  it('EVT-006: a short trace expands without the scroll cap; a long one scrolls', async () => {
    const user = userEvent.setup();
    const { container, rerender } = render(<ReasoningCard item={reasoningItem()} />);
    await user.click(screen.getByText('Reasoning').closest('.trow') as HTMLElement);
    const shortDetail = container.querySelector('.trow-detail');
    expect(shortDetail).not.toBeNull();
    expect(shortDetail).not.toHaveClass('scroll');

    const longText = Array.from({ length: 42 }, (_, i) => `line ${i + 1}`).join('\n');
    rerender(<ReasoningCard item={reasoningItem({ text: longText })} />);
    // Same component instance — the open state survives the rerender.
    expect(container.querySelector('.trow-detail')).toHaveClass('scroll');
  });
});
