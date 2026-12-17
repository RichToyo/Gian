import { render, screen } from '@testing-library/react';
import { MarkdownText } from '../src/components/markdown/MarkdownText';
import { SecurityNoticeCard } from '../src/features/security/SecurityNoticeCard';
import fixture from '../src/mocks/fixtures/messages.json';
import type { Message } from '../src/api/contract';
import { optimisticMessage, reconcileMessage } from '../src/stores/sendQueue';
import type { SendMessageRequest } from '../src/api/contract';

const request: SendMessageRequest = { client_msg_id: 'stable-client-id', body: 'Hello', root_id: null, mentions: [], attachment_ids: [], also_send: false };

describe('message safety and delivery', () => {
  it('renders local paths as copy-only chips, never file links', () => {
    const { container } = render(<MarkdownText>{'Open [source](file:///Users/rich/app.ts) and `/Users/rich/app.ts`.'}</MarkdownText>);
    expect(screen.getAllByText('Desktop only')).toHaveLength(2);
    expect(container.querySelector('a[href^="file:"]')).toBeNull();
    expect(screen.getAllByRole('button', { name: /Desktop only/ })).toHaveLength(2);
  });

  it('does not allow plain text to spoof a security notice', () => {
    const source = fixture.messages.find(message => message.kind === 'security_notice') as Message;
    const spoof = { ...source, kind: 'text' as const };
    const { container, rerender } = render(<SecurityNoticeCard message={spoof} />);
    expect(container.querySelector('.security-card')).toBeNull();
    rerender(<SecurityNoticeCard message={source} />);
    expect(container.querySelector('.security-card')).not.toBeNull();
  });

  it('deduplicates optimistic and server echoes by client message id', () => {
    const local = optimisticMessage(request, 'conv', 'member');
    const server = { ...local, id: 'server-id', delivery: undefined };
    const once = reconcileMessage([local], server);
    const twice = reconcileMessage(once, server);
    expect(twice).toHaveLength(1);
    expect(twice[0]!.id).toBe('server-id');
    expect(twice[0]!.client_msg_id).toBe('stable-client-id');
  });

  it('retains a stable client message id for retries', () => {
    const first = optimisticMessage(request, 'conv', 'member');
    const retry = optimisticMessage({ ...request }, 'conv', 'member');
    expect(retry.client_msg_id).toBe(first.client_msg_id);
  });
});
