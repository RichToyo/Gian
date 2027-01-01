// What is on screen is what gets sent: a key that comes right after an edit,
// before React has rendered it, still sends (stores, picks) the newest draft.
// Every test puts the edit and the key in one step, so none depends on load.
import { Profiler, type ReactNode } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session, SlashCommand } from '@gian/shared';
import {
  Composer,
  injectComposerAttachment,
  injectComposerContextItems,
  injectComposerDocumentDraft,
  injectComposerDraft,
} from '../src/components/Composer.js';
import { clearComposerCapabilityCaches } from '../src/components/composer/capabilities.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { loadSlashCommands } from '../src/api.js';
import { press, typeAndThen, typeInlineComposer } from './inline-composer-test-utils.js';

vi.mock('../src/api.js', () => ({
  loadProxyModels: vi.fn(async () => []),
  loadProxyCapabilities: vi.fn(async () => ({})),
  loadSlashCommands: vi.fn(async () => []),
  loadSessionSlashCommands: vi.fn(async () => []),
  loadNativeConfig: vi.fn(async () => null),
}));

const session = (id = 'session-a'): Session => ({
  id, name: id, type: 'coding', workspace_id: 'workspace-1', executor: 'codex', model: 'gpt-5.6-sol',
  approval_mode: 'ask', thinking_effort: 'medium', active_channel: 'web', status: 'done', archived: 0,
  worktree_path: null, branch: null, base_branch: null, worktree_outcome: null, native_session_id: null,
  service_tier: null, executor_config: { schemaVersion: 1, values: {} }, native_config_options: [],
  created_at: '2026-07-29T00:00:00.000Z', updated_at: '2026-07-29T00:00:00.000Z',
} as Session);

type Props = Partial<React.ComponentProps<typeof Composer>>;
const callbacks = () => ({
  onSend: vi.fn(), onSendSkill: vi.fn(), onStop: vi.fn(), onQueueAdd: vi.fn(), onSteer: vi.fn(), onSetMode: vi.fn(),
  onSetModel: vi.fn(), onSetEffort: vi.fn(), onSetNativeConfig: vi.fn(), onSetServiceTier: vi.fn(),
});
const element = (props: Props, wrap: (composer: ReactNode) => ReactNode = composer => composer) => (
  <LocaleProvider locale="en">
    {wrap(<Composer session={session()} executor="codex" workspaceId="workspace-1" canSteer disabled={false} running={false}
                    {...callbacks()} {...props} />)}
  </LocaleProvider>
);
async function open(props: Props = {}) {
  const calls = callbacks();
  const view = render(element({ ...calls, ...props }));
  await act(async () => {}); // the agent's models and modes have loaded
  return { ...calls, ...view, box: screen.getByRole('textbox') };
}
const busy = { disabled: true, running: true } as const;
const stored = (id = 'session-a') => JSON.parse(localStorage.getItem(`gian.composer.draft.v4.${id}`) ?? 'null') as
  { text: string; attachments: unknown[]; contextItems: unknown[] } | null;
const shot = { path: '/store/screen.png', name: 'screen.png', mime: 'image/png', size: 42 };
const notes = { type: 'folder' as const, id: 'folder-1', path: '/work/notes', name: 'notes' };

beforeEach(() => {
  localStorage.clear();
  clearComposerCapabilityCaches();
  vi.mocked(loadSlashCommands).mockReset().mockResolvedValue([]);
  Object.defineProperties(URL, {
    createObjectURL: { configurable: true, value: vi.fn(() => 'blob:preview') },
    revokeObjectURL: { configurable: true, value: vi.fn() },
  });
});

describe.each([['rendered late', true], ['not even committed by the editor', false]])('the last letter, %s', (_name, committed) => {
  const last = (box: HTMLElement, next: () => void) => {
    typeInlineComposer(box, 'Include the earlier resul');
    typeAndThen(box, 't', next, { committed });
  };

  it('goes out with Enter', async () => {
    const { box, onSend } = await open();
    last(box, () => press(box, 'Enter'));
    expect(onSend.mock.calls).toEqual([['Include the earlier result', undefined]]);
    expect(box).toHaveTextContent('');
  });

  it('goes out with the Send button', async () => {
    const { box, onSend } = await open();
    last(box, () => screen.getByRole('button', { name: 'Send' }).click());
    expect(onSend.mock.calls).toEqual([['Include the earlier result', undefined]]);
  });

  it('goes into the queue while the agent is busy', async () => {
    const { box, onQueueAdd } = await open(busy);
    last(box, () => press(box, 'Enter'));
    expect(onQueueAdd.mock.calls).toEqual([['Include the earlier result', [], undefined, undefined]]);
  });

  it.each([['Cmd', { metaKey: true }], ['Ctrl', { ctrlKey: true }]])('steers the active turn with %s+Enter', async (_key, modifier) => {
    const { box, onSteer, onQueueAdd } = await open(busy);
    last(box, () => press(box, 'Enter', modifier));
    expect(onSteer.mock.calls).toEqual([['Include the earlier result', undefined, expect.objectContaining({ text: 'Include the earlier result' })]]);
    expect(onQueueAdd).not.toHaveBeenCalled();
  });

  it('is enough for a message of one letter with Cmd+Enter', async () => {
    const { box, onSteer } = await open(busy);
    typeAndThen(box, 'y', () => press(box, 'Enter', { metaKey: true }), { committed });
    expect(onSteer.mock.calls).toEqual([['y', undefined, expect.objectContaining({ text: 'y' })]]);
  });

  it('is sent once when Enter comes twice', async () => {
    const { box, onSend } = await open();
    last(box, () => { press(box, 'Enter'); press(box, 'Enter'); });
    expect(onSend).toHaveBeenCalledTimes(1);
  });
});

describe('files and mentions added right before the key', () => {
  it.each([
    ['Enter', {}, {}], ['the queue', busy, {}], ['Cmd+Enter', busy, { metaKey: true }],
  ] as const)('go out with %s', async (_way, props, modifier) => {
    const { box, onSend, onQueueAdd, onSteer } = await open(props);
    typeInlineComposer(box, 'Look at');
    act(() => {
      injectComposerAttachment('session-a', shot);
      injectComposerContextItems('session-a', [notes]);
      press(box, 'Enter', modifier);
    });
    const [text, second, third, fourth] = [onSend, onQueueAdd, onSteer].flatMap(call => call.mock.calls)[0]!;
    const sent = Array.isArray(second) ? { attachments: second, contextItems: third, composerDocument: fourth } : second;
    expect(text).toBe('Look at');
    expect(sent.attachments).toEqual([expect.objectContaining(shot)]);
    expect(sent.contextItems).toEqual([notes]);
    expect(sent.composerDocument.segments.filter((segment: { type: string }) => segment.type === 'reference')).toHaveLength(2);
  });
});

describe('a slash command picked with Enter', () => {
  const command = (name: string): SlashCommand => ({ name, description: name, source: 'builtin' } as SlashCommand);
  let workspaces = 0;
  async function openWithCommands() {
    vi.mocked(loadSlashCommands).mockResolvedValue([command('/release'), command('/review')]);
    // The command list is cached per workspace.
    const view = await open({ workspaceId: `commands-${workspaces += 1}` });
    expect(loadSlashCommands).toHaveBeenCalled();
    return view;
  }

  it.each(['Enter', 'Tab'])('is the one for the text on screen, not for the letters before it (%s)', async key => {
    const { box, onSend } = await openWithCommands();
    typeInlineComposer(box, '/re');
    expect(await screen.findByRole('listbox')).toHaveTextContent('/release');
    typeAndThen(box, 'v', () => press(box, key));
    expect(box).toHaveTextContent('/review');
    expect(onSend).not.toHaveBeenCalled();
  });

  it('is picked also when the menu has not opened yet', async () => {
    const { box, onSend } = await openWithCommands();
    typeAndThen(box, '/rev', () => press(box, 'Enter'));
    expect(box).toHaveTextContent('/review');
    expect(onSend).not.toHaveBeenCalled();
  });

  it('gives way to the message when the text has moved on', async () => {
    const { box, onSend } = await openWithCommands();
    typeInlineComposer(box, '/review');
    await screen.findByRole('listbox');
    typeAndThen(box, ' the build', () => press(box, 'Enter'));
    expect(onSend.mock.calls).toEqual([['/review the build', undefined]]);
  });

  it('stays closed after Escape until the text changes', async () => {
    const { box, onSend } = await openWithCommands();
    typeInlineComposer(box, '/re');
    await screen.findByRole('listbox');
    typeAndThen(box, 'v', () => press(box, 'Escape'));
    expect(screen.queryByRole('listbox')).toBeNull();
    act(() => press(box, 'Enter'));
    expect(onSend.mock.calls).toEqual([['/rev', undefined]]);
  });
});

describe('no draft is lost', () => {
  it('keeps the whole draft when a send fails', async () => {
    const onSend = vi.fn(() => Promise.reject(new Error('Translation cancelled')));
    const { box } = await open({ onSend });
    typeInlineComposer(box, 'keep this draf');
    typeAndThen(box, 't', () => press(box, 'Enter'));
    await waitFor(() => expect(box).toHaveAttribute('contenteditable', 'true'));
    expect(onSend).toHaveBeenCalledWith('keep this draft', undefined);
    expect(box).toHaveTextContent('keep this draft');
    expect(stored()?.text).toBe('keep this draft');
  });

  it('stores the last letter when the composer goes away with it', async () => {
    const { box, unmount } = await open();
    typeInlineComposer(box, 'not sent ye');
    typeAndThen(box, 't', unmount);
    expect(stored()?.text).toBe('not sent yet');
  });

  it('leaves nothing behind when the composer goes away right after a send', async () => {
    const { box, onSend, unmount } = await open();
    typeInlineComposer(box, 'sent');
    act(() => { press(box, 'Enter'); unmount(); });
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(stored()).toBeNull();
  });

  it('stores nothing for a composer whose draft was thrown away', async () => {
    const { box, unmount } = await open();
    typeInlineComposer(box, 'draft');
    localStorage.clear();
    unmount();
    expect(stored()).toBeNull();
  });

  it('keeps each session its own draft when the composer changes sessions', async () => {
    injectComposerDraft('session-b', 'second');
    const { box, rerender } = await open();
    typeInlineComposer(box, 'firs');
    typeAndThen(box, 't', () => rerender(element({ session: session('session-b') })));
    expect(stored('session-a')?.text).toBe('first');
    expect(box).toHaveTextContent('second');
    expect(stored('session-b')?.text).toBe('second');
  });

  it('adds text from elsewhere to everything typed so far', async () => {
    const { box } = await open();
    typeInlineComposer(box, 'my not');
    typeAndThen(box, 'e', () => injectComposerDraft('session-a', 'commit and push'));
    expect(stored()?.text).toBe('my note\n\ncommit and push');
    expect(box).toHaveTextContent('my notecommit and push');
  });

  it('does not bring a sent message back with text from elsewhere', async () => {
    const { box, onSend } = await open();
    typeInlineComposer(box, 'sent');
    act(() => { press(box, 'Enter'); injectComposerDraft('session-a', 'commit and push'); });
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(stored()?.text).toBe('commit and push');
  });

  it('takes the files and mentions of a restored message into an open composer', async () => {
    const { box, onSend } = await open();
    act(() => injectComposerDocumentDraft('session-a', {
      version: 1,
      segments: [
        { type: 'text', text: 'Look at ' },
        { type: 'reference', id: 'file-1', referenceType: 'attachment', label: shot.name },
        { type: 'reference', id: notes.id, referenceType: 'context', label: notes.name },
      ],
    }, [{ id: 'file-1', ...shot }], [notes]));
    act(() => press(box, 'Enter'));
    expect(onSend).toHaveBeenCalledWith('Look at', expect.objectContaining({
      attachments: [expect.objectContaining(shot)], contextItems: [notes],
    }));
  });
});

describe('typing', () => {
  it('leaves Enter to a running composition and sends the finished word', async () => {
    const { box, onSend } = await open();
    typeInlineComposer(box, 'caf');
    act(() => { box.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' })); });
    typeAndThen(box, 'é', () => press(box, 'Enter', { isComposing: true }));
    expect(onSend).not.toHaveBeenCalled();
    act(() => { box.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: 'é' })); });
    expect(box).toHaveTextContent('café');
    typeAndThen(box, ' олé', () => press(box, 'Enter'));
    expect(onSend.mock.calls).toEqual([['café олé', undefined]]);
  });

  it('renders no more often per letter than it did with two states', async () => {
    const commits = vi.fn();
    render(element({}, composer => <Profiler id="composer" onRender={commits}>{composer}</Profiler>));
    await act(async () => {});
    const box = screen.getByRole('textbox');
    fireEvent.focus(box);
    typeInlineComposer(box, 'a');
    for (const letter of 'nswer') {
      commits.mockClear();
      typeInlineComposer(box, letter);
      expect(commits.mock.calls.length).toBeLessThanOrEqual(2);
    }
  });
});
