import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { CompanyImProvider, createMockCompanyImApi, type CompanyImApi, type MockCompanyImOptions } from '../src/company-im/index.js';
import { CompanyImView, type CompanyImViewProps } from '../src/company-im/view/CompanyImView.js';

function mount(options: MockCompanyImOptions = {}, props: Partial<CompanyImViewProps> = {}, wrap?: (api: CompanyImApi) => CompanyImApi) {
  const mock = createMockCompanyImApi(options);
  const api = wrap ? wrap(mock) : mock;
  render(<CompanyImProvider api={api}><CompanyImView {...props} /></CompanyImProvider>);
  return mock;
}
const view = () => screen.getByTestId('company-im-view');

describe('company IM view (M1)', () => {
  it('puts Home first, then Threads · Later · Drafts, Channels and one DMs section', async () => {
    mount();
    await screen.findByTestId('im-home');
    const order = ['im-nav-home', 'im-nav-threads', 'im-nav-later', 'im-nav-drafts', 'im-section-channels', 'im-section-dms']
      .map(id => screen.getByTestId(id));
    for (let i = 1; i < order.length; i += 1) {
      expect(order[i - 1]!.compareDocumentPosition(order[i]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
    const channels = within(screen.getByTestId('im-section-channels'));
    expect(await channels.findByTestId('im-row-c-release')).toHaveTextContent('release@1');
    expect(channels.queryByTestId('im-row-c-infra')).toBeNull();
    const dms = within(screen.getByTestId('im-section-dms'));
    expect(dms.getByTestId('im-row-d-triage')).toHaveTextContent("Triage@ Priya's Mac mini");
    expect(screen.getAllByTestId('im-home-item').length).toBeGreaterThan(0);
  });

  it('opens a conversation, marks it read and routes path / URL links to Panel 2', async () => {
    const onOpenPath = vi.fn();
    const onOpenUrl = vi.fn();
    const mock = mount({}, { initialSelection: { kind: 'conversation', id: 'd-devbot' }, onOpenPath, onOpenUrl });
    const markRead = vi.spyOn(mock, 'markRead');
    const pane = await screen.findByTestId('im-conversation');
    await within(pane).findByText(/Three open threads/);
    fireEvent.click(within(pane).getByTestId('im-path'));
    expect(onOpenPath).toHaveBeenCalledWith('packages/web/src/company-im/README.md', undefined);
    await waitFor(() => expect(markRead).toHaveBeenCalledWith('d-devbot', 'b2'));
  });

  it('opens URLs through the handler', async () => {
    const onOpenUrl = vi.fn();
    mount({}, { initialSelection: { kind: 'conversation', id: 'c-release' }, onOpenUrl });
    const links = await screen.findAllByTestId('im-url');
    fireEvent.click(links[0]!);
    expect(onOpenUrl).toHaveBeenCalledWith('https://docs.acme.example/release/0.8.0');
  });

  it('shows the hover bar actions; Edit only on your own messages', async () => {
    mount({}, { initialSelection: { kind: 'conversation', id: 'd-priya' } });
    const mine = (await screen.findAllByTestId('im-message')).find(m => m.dataset.message === 'p2')!;
    const theirs = screen.getAllByTestId('im-message').find(m => m.dataset.message === 'p1')!;
    expect(within(mine).getByTestId('im-hover-edit')).toBeInTheDocument();
    expect(within(theirs).queryByTestId('im-hover-edit')).toBeNull();
    fireEvent.click(within(mine).getByTestId('im-hover-edit'));
    expect(await screen.findByTestId('im-edit')).toBeInTheDocument();
  });

  it('hides edit and reactions, and disables send, when the adapter cannot run them (HTTP today)', async () => {
    mount({}, { initialSelection: { kind: 'conversation', id: 'd-priya' } },
      api => ({ ...api, supports: op => !['send', 'edit', 'react', 'reactions'].includes(op) }));
    await screen.findAllByTestId('im-message');
    expect(screen.queryByTestId('im-hover-edit')).toBeNull();
    expect(screen.queryByLabelText('React 👍')).toBeNull();
    expect(screen.getByTestId('im-composer')).toHaveTextContent('Sending from Gian isn’t available for company rooms yet.');
    expect(screen.getByTestId('im-composer-send')).toBeDisabled();
  });

  it('shows the empty view (R6-D10)', async () => {
    mount({ empty: true }, { onNewMessage: () => undefined });
    expect(await screen.findByText('No company conversations yet')).toBeInTheDocument();
  });

  it('keeps what this Mac has while disconnected, with a banner, and holds sending (R6-D10)', async () => {
    mount({ scenario: 'disconnected' }, { initialSelection: { kind: 'conversation', id: 'c-release' } });
    expect(await screen.findByTestId('im-disconnected')).toHaveTextContent('Disconnected.');
    await screen.findAllByTestId('im-message');
    expect(screen.getByTestId('im-composer')).toHaveTextContent('Sending waits until company IM reconnects.');
  });

  it('shows Access ended and the not-set-up view', async () => {
    mount({ scenario: 'auth_failed' }, { onOpenSettings: () => undefined });
    await waitFor(() => expect(view().dataset.state).toBe('access-ended'));
    expect(screen.getByText('Access ended')).toBeInTheDocument();
  });

  it('offers Settings when company IM is not set up', async () => {
    const onOpenSettings = vi.fn();
    mount({ scenario: 'unenrolled' }, { onOpenSettings });
    fireEvent.click(await screen.findByRole('button', { name: /Set up in Settings/ }));
    expect(onOpenSettings).toHaveBeenCalled();
  });
});
