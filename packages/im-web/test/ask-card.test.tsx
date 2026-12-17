import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Ask } from '../src/api/contract';
import { ApiError } from '../src/api/http';
import { AskCard } from '../src/features/ask/AskCard';
import fixture from '../src/mocks/fixtures/asks.json';

const pendingAsk = fixture.pending as Ask;

function askWith(values: Partial<Ask> = {}): Ask {
  return { ...pendingAsk, expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(), ...values };
}

function choose(label = 'Deploy now') {
  fireEvent.pointerDown(screen.getByRole('button', { name: label }), { button: 0 });
}

describe('AskCard', () => {
  beforeEach(() => { sessionStorage.clear(); });
  afterEach(() => { vi.useRealTimers(); });

  it('locks on pointer down and submits only once for rapid duplicate input', async () => {
    let resolveAnswer!: () => void;
    const onAnswer = vi.fn(() => new Promise<void>(resolve => { resolveAnswer = resolve; }));
    render(<AskCard ask={askWith()} onAnswer={onAnswer} />);

    choose();
    choose('Wait for QA');
    fireEvent.click(screen.getByRole('button', { name: 'Deploy now' }));

    expect(onAnswer).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Deploy now' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Wait for QA' })).toBeDisabled();
    expect(screen.getByLabelText('Decision request')).toHaveAttribute('aria-busy', 'true');

    resolveAnswer();
    expect(await screen.findByText('Pending confirmation')).toBeInTheDocument();
  });

  it('reuses the exact answer id when retrying a network failure', async () => {
    const onAnswer = vi.fn()
      .mockRejectedValueOnce(new ApiError(0, 'NETWORK_ERROR'))
      .mockResolvedValueOnce(undefined);
    render(<AskCard ask={askWith()} onAnswer={onAnswer} />);

    choose();
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    await screen.findByText('Pending confirmation');

    expect(onAnswer).toHaveBeenCalledTimes(2);
    expect(onAnswer.mock.calls[1]![0]).toEqual(onAnswer.mock.calls[0]![0]);
  });

  it('settles to the attached final ask on a 409 conflict', async () => {
    const answered = askWith({ status: 'answered_elsewhere', selected_option_id: 'wait' });
    const conflict = new ApiError(409, 'ALREADY_ANSWERED') as ApiError & { ask: Ask };
    conflict.ask = answered;
    render(<AskCard ask={askWith()} onAnswer={vi.fn().mockRejectedValue(conflict)} />);

    choose();

    expect(await screen.findByText('Answered on another device/tab', { selector: 'strong' })).toBeInTheDocument();
    expect(screen.getByText('Wait for QA', { selector: 'span' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Deploy now' })).toBeNull();
  });

  it('shows the assigned-owner error and stays inert on a 403', async () => {
    render(<AskCard ask={askWith()} onAnswer={vi.fn().mockRejectedValue(new ApiError(403, 'FORBIDDEN'))} />);

    choose();

    expect(await screen.findByRole('alert')).toHaveTextContent('Only the assigned owner can answer this request.');
    expect(screen.getByRole('button', { name: 'Deploy now' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('reconciles immediately to an authoritative server status update', () => {
    const onAnswer = vi.fn().mockResolvedValue(undefined);
    const { rerender } = render(<AskCard ask={askWith({ status: 'awaiting_device', selected_option_id: 'deploy' })} onAnswer={onAnswer} />);

    rerender(<AskCard ask={askWith({ status: 'answered', selected_option_id: 'deploy', answered_at: '2026-12-17T05:45:00Z' })} onAnswer={onAnswer} />);

    expect(screen.getByText('Answered', { selector: 'strong' })).toBeInTheDocument();
    expect(screen.getByText('Deploy now', { selector: 'span' })).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('does not let a late submission failure override a server update', async () => {
    let rejectAnswer!: (error: Error) => void;
    const onAnswer = vi.fn(() => new Promise<void>((_resolve, reject) => { rejectAnswer = reject; }));
    const { rerender } = render(<AskCard ask={askWith()} onAnswer={onAnswer} />);
    choose();
    rerender(<AskCard ask={askWith({ status: 'cancelled' })} onAnswer={onAnswer} />);

    await act(async () => { rejectAnswer(new ApiError(0, 'NETWORK_ERROR')); });

    expect(screen.getByText('Cancelled', { selector: 'strong' })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it.each(['expired', 'cancelled'] as const)('renders an inert %s card', status => {
    render(<AskCard ask={askWith({ status })} onAnswer={vi.fn()} />);

    expect(screen.getByText(status === 'expired' ? 'Expired' : 'Cancelled', { selector: 'strong' })).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('expires when the calibrated countdown reaches zero', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-17T05:00:00Z'));
    render(<AskCard ask={askWith({ expires_at: '2026-12-17T05:00:02Z' })} onAnswer={vi.fn()} serverTimeOffsetMs={500} />);

    expect(screen.getByText('Expires in 0m 2s')).toBeInTheDocument();
    act(() => { vi.advanceTimersByTime(2100); });

    expect(screen.getByText('Expired', { selector: 'strong' })).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('reuses the persisted answer id after remounting', async () => {
    const firstAnswer = vi.fn().mockRejectedValue(new ApiError(0, 'NETWORK_ERROR'));
    const first = render(<AskCard ask={askWith()} onAnswer={firstAnswer} />);
    choose();
    await screen.findByRole('button', { name: 'Retry' });
    first.unmount();

    const secondAnswer = vi.fn().mockRejectedValue(new ApiError(0, 'NETWORK_ERROR'));
    render(<AskCard ask={askWith()} onAnswer={secondAnswer} />);
    choose();
    await screen.findByRole('button', { name: 'Retry' });

    await waitFor(() => expect(secondAnswer).toHaveBeenCalledTimes(1));
    expect(secondAnswer.mock.calls[0]![0].answer_id).toBe(firstAnswer.mock.calls[0]![0].answer_id);
  });
});
