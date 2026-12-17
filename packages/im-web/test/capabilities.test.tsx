import { render, screen } from '@testing-library/react';
import { Sidebar } from '../src/features/sidebar/Sidebar';
import { SessionProvider } from '../src/stores/session';
import { RouterProvider } from '../src/app/router';
import fixture from '../src/mocks/fixtures/session.json';
import conversations from '../src/mocks/fixtures/conversations.json';
import type { ConversationsResponse } from '../src/api/contract';
const fixtureConversations = (conversations as ConversationsResponse).conversations;

describe('capability and role gating', () => {
  it('omits absent Home and Threads and hides admin from members', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ ...fixture.session, role: 'member', capabilities: [] }));
    render(<RouterProvider><SessionProvider><Sidebar conversations={fixtureConversations} onCreated={() => undefined} onRefresh={() => undefined} /></SessionProvider></RouterProvider>);
    expect(await screen.findByText('Richlogic Co.')).toBeInTheDocument();
    expect(screen.queryByText('Home')).not.toBeInTheDocument();
    expect(screen.queryByText('Threads')).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Company Admin' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Search conversation')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Edit message')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Receipts')).not.toBeInTheDocument();
  });

  it('shows admin only to owners with declared navigation capabilities', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(fixture.session));
    render(<RouterProvider><SessionProvider><Sidebar conversations={fixtureConversations} onCreated={() => undefined} onRefresh={() => undefined} /></SessionProvider></RouterProvider>);
    expect(await screen.findByText('Home')).toBeInTheDocument();
    expect(screen.getByText('Threads')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Company Admin' })).toBeInTheDocument();
  });
});
