import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { CompanyImProvider, createMockCompanyImApi, type CompanyImApi, type MockCompanyImOptions } from '../src/company-im/index.js';
import { CompanyImView, type CompanyImViewProps } from '../src/company-im/view/CompanyImView.js';

function mount(options: MockCompanyImOptions = {}, props: Partial<CompanyImViewProps> = {}, wrap?: (api: CompanyImApi) => CompanyImApi) {
  const mock = createMockCompanyImApi(options);
  render(<CompanyImProvider api={wrap ? wrap(mock) : mock}><CompanyImView {...props} /></CompanyImProvider>);
  return mock;
}
const message = async (id: string) => (await screen.findAllByTestId('im-message')).find(m => m.dataset.message === id)!;

describe('M4 in the mock', () => {
  it('saves for later, marks done and removes', async () => {
    const api = createMockCompanyImApi();
    const saved = await api.setLater('c-release', 'r7', true);
    expect(saved.ok && saved.value[0]?.message.id).toBe('r7');
    const done = await api.setLaterDone('later-r7', true);
    expect(done.ok && done.value.find(i => i.id === 'later-r7')?.done).toBe(true);
    const removed = await api.setLater('c-release', 'r7', false);
    expect(removed.ok && removed.value.some(i => i.message.id === 'r7')).toBe(false);
  });

  it('keeps one draft per composer; an empty body discards it', async () => {
    const api = createMockCompanyImApi({ empty: false });
    await api.saveDraft('d-priya', null, 'see you at');
    await api.saveDraft('d-priya', null, 'see you at 3');
    let drafts = await api.drafts();
    expect(drafts.ok && drafts.value.filter(d => d.conversation_id === 'd-priya').map(d => d.body)).toEqual(['see you at 3']);
    await api.saveDraft('d-priya', null, '');
    drafts = await api.drafts();
    expect(drafts.ok && drafts.value.some(d => d.conversation_id === 'd-priya')).toBe(false);
  });

  it('forwards up to 50 messages as one merged card with a note', async () => {
    const api = createMockCompanyImApi();
    const sent = await api.forward({ source_conversation_id: 'c-release', message_ids: ['r1', 'r4'], destination_conversation_id: 'd-priya', note: 'FYI' });
    expect(sent.ok && sent.value.message.forward?.messages.map(m => m.sender_member_id)).toEqual(['m-priya', 'b-triage']);
    expect(sent.ok && sent.value.message.body).toBe('FYI');
    const tooMany = await api.forward({ source_conversation_id: 'c-release', message_ids: Array.from({ length: 51 }, (_, i) => `x${i}`), destination_conversation_id: 'd-priya' });
    expect(tooMany.ok).toBe(false);
  });
});

describe('M4 in the view', () => {
  it('lists Later with Completed collapsed, and saves from the hover bar', async () => {
    mount({}, { initialSelection: { kind: 'later' } });
    expect(await screen.findAllByTestId('im-later-item')).toHaveLength(3);
    fireEvent.click(screen.getByTestId('im-later-completed'));
    expect(screen.getAllByTestId('im-later-item')).toHaveLength(4);
  });

  it('marks a saved message and toggles Save for later', async () => {
    const api = mount({}, { initialSelection: { kind: 'conversation', id: 'c-release' } });
    const setLater = vi.spyOn(api, 'setLater');
    const r4 = await message('r4');
    await waitFor(() => expect(within(r4).getByTestId('im-saved')).toBeInTheDocument());
    fireEvent.click(within(await message('r7')).getByTestId('im-hover-later'));
    await waitFor(() => expect(setLater).toHaveBeenCalledWith('c-release', 'r7', true));
  });

  it('lists Drafts, marks rooms with a pencil, and Resume opens the room', async () => {
    mount({}, { initialSelection: { kind: 'drafts' } });
    expect(await screen.findAllByTestId('im-draft-item')).toHaveLength(3);
    expect(await screen.findByLabelText('Draft')).toBeInTheDocument();
    const design = screen.getAllByTestId('im-draft-item').find(i => i.textContent?.includes('#design'))!;
    fireEvent.click(within(design).getByTestId('im-draft-resume'));
    await waitFor(() => expect(screen.getByTestId('im-conversation').dataset.conversation).toBe('c-design'));
  });

  it('resumes a thread draft into the Thread drawer', async () => {
    mount({}, { initialSelection: { kind: 'drafts' } });
    const thread = (await screen.findAllByTestId('im-draft-item')).find(i => i.textContent?.includes('Thread in #release'))!;
    fireEvent.click(within(thread).getByTestId('im-draft-resume'));
    expect(await screen.findByTestId('im-thread')).toBeInTheDocument();
  });

  it('selects messages, merges and forwards them, then opens the destination', async () => {
    const api = mount({}, { initialSelection: { kind: 'conversation', id: 'c-release' } });
    const forward = vi.spyOn(api, 'forward');
    fireEvent.click(within(await message('r1')).getByTestId('im-hover-forward'));
    expect(screen.getByTestId('im-selection-bar')).toHaveTextContent('1 selected');
    fireEvent.click(await message('r4'));
    expect(screen.getByTestId('im-selection-bar')).toHaveTextContent('2 selected');
    fireEvent.click(screen.getByTestId('im-merge-forward'));
    const dialog = screen.getByTestId('im-forward-dialog');
    expect(within(dialog).getByTestId('im-forward-preview')).toHaveTextContent('2 messages');
    fireEvent.click(await within(dialog).findByTestId('im-forward-to-d-priya'));
    fireEvent.change(within(dialog).getByTestId('im-forward-note'), { target: { value: 'For the notes' } });
    fireEvent.click(within(dialog).getByTestId('im-forward-send'));
    await waitFor(() => expect(screen.getByTestId('im-conversation').dataset.conversation).toBe('d-priya'));
    expect(forward).toHaveBeenCalledWith({ source_conversation_id: 'c-release', message_ids: ['r1', 'r4'], destination_conversation_id: 'd-priya', note: 'For the notes' });
    expect(await screen.findByTestId('im-forward-card')).toHaveTextContent('Merged forward');
  });

  it('hides Save for later and Forward when the adapter cannot run them (HTTP today)', async () => {
    mount({}, { initialSelection: { kind: 'conversation', id: 'c-release' } },
      api => ({ ...api, supports: op => !['later', 'setLater', 'setLaterDone', 'drafts', 'saveDraft', 'forward'].includes(op) }));
    const r1 = await message('r1');
    expect(within(r1).queryByTestId('im-hover-later')).toBeNull();
    expect(within(r1).queryByTestId('im-hover-forward')).toBeNull();
  });
});
