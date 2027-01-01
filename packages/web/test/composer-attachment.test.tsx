import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Session } from '@gian/shared';
import { $getRoot, KEY_BACKSPACE_COMMAND, UNDO_COMMAND, type LexicalEditor } from 'lexical';

import {
  Composer,
  injectComposerAttachment,
  injectComposerContextItems,
} from '../src/components/Composer.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { uploadAttachment } from '../src/api.js';
import { createOperationDispatcher } from '../src/operations/dispatcher.js';
import { createOperationStore } from '../src/operations/store.js';
import { OperationDispatcherProvider, OperationStoreProvider } from '../src/operations/use-operations.js';
import { ImageZoomContext } from '../src/transcript/items.js';
import { OPENS, watchOpenGestures } from '../src/workbench/open-gesture.js';
import { typeInlineComposer } from './inline-composer-test-utils.js';

const { pickResourcesMock, screenshotStartMock, desktopScreenshotAvailable } = vi.hoisted(() => ({
  pickResourcesMock: vi.fn(),
  screenshotStartMock: vi.fn(),
  desktopScreenshotAvailable: { current: false },
}));

vi.mock('../src/desktop-bridge.js', () => ({
  desktopBridge: () => ({
    resources: { pick: pickResourcesMock },
    ...(desktopScreenshotAvailable.current
      ? { screenshot: { start: screenshotStartMock, setTarget: vi.fn(async () => true) } }
      : {}),
  }),
}));

vi.mock('../src/api.js', () => ({
  loadProxyModels: vi.fn().mockResolvedValue([]),
  loadSlashCommands: vi.fn().mockResolvedValue([]),
  loadSessionSlashCommands: vi.fn().mockResolvedValue([]),
  loadNativeConfig: vi.fn().mockResolvedValue(null),
  uploadAttachment: vi.fn(),
  // Imported by operations/session.js (pulled in via use-operations.js).
  dropSession: vi.fn(),
  mergeSession: vi.fn(),
}));

const SESSION = {
  id: 'session-attachment',
  name: 'Attachment test',
  type: 'coding',
  workspace_id: 'workspace-1',
  executor: 'claude',
  model: null,
  approval_mode: 'ask',
  thinking_effort: null,
  active_channel: 'web',
  status: 'idle',
  archived: 0,
  worktree_path: null,
  branch: null,
  base_branch: null,
  worktree_outcome: null,
  native_session_id: 'native-1',
  service_tier: null,
  executor_config: { schemaVersion: 1, values: {} },
  native_config_options: [],
  created_at: '2026-07-30T00:00:00.000Z',
  updated_at: '2026-07-30T00:00:00.000Z',
} as Session;

function renderComposer(options: { session?: Session; variant?: 'full' | 'fixed'; workingTree?: { id: string; path: string } } = {}) {
  const onSend = vi.fn();
  const session = options.session ?? SESSION;
  // The Composer dispatches message.uploadAttachment through the operation
  // layer — mount the providers with a real (transport-less: REST op)
  // dispatcher, as App does.
  const store = createOperationStore();
  const dispatcher = createOperationDispatcher({ store });
  const view = render(
    <LocaleProvider locale="en">
      <OperationStoreProvider store={store}>
        <OperationDispatcherProvider dispatcher={dispatcher}>
          <Composer
            session={session}
            variant={options.variant}
            executor="claude"
            workspaceId="workspace-1"
            workingTree={options.workingTree ?? null}
            disabled={false}
            running={false}
            onSend={onSend}
            onSendSkill={vi.fn()}
            onStop={vi.fn()}
            onQueueAdd={vi.fn()}
            onSetMode={vi.fn()}
            onSetModel={vi.fn()}
            onSetEffort={vi.fn()}
          />
        </OperationDispatcherProvider>
      </OperationStoreProvider>
    </LocaleProvider>,
  );
  return { onSend, unmount: view.unmount };
}

describe('Composer file attachments', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.mocked(uploadAttachment).mockReset();
    pickResourcesMock.mockReset();
    pickResourcesMock.mockResolvedValue({ resources: [], rejectedFiles: [] });
    screenshotStartMock.mockReset();
    desktopScreenshotAvailable.current = false;
    Object.defineProperties(URL, {
      createObjectURL: { configurable: true, value: vi.fn(() => 'blob:attachment-preview') },
      revokeObjectURL: { configurable: true, value: vi.fn() },
    });
  });

  it('enables the existing picker and sends an uploaded generic file', async () => {
    const user = userEvent.setup();
    vi.mocked(uploadAttachment).mockResolvedValue({
      path: '/tmp/gian/attachments/session-attachment/uuid.txt',
      name: 'notes.txt',
      size: 5,
      mime: 'text/plain',
    });
    const { onSend } = renderComposer();

    pickResourcesMock.mockResolvedValue({
      resources: [{
        type: 'file',
        name: 'notes.txt',
        mime: 'text/plain',
        size: 5,
        data: new Uint8Array(Buffer.from('hello')),
      }],
      rejectedFiles: [],
    });
    await user.click(screen.getByRole('button', { name: 'Add files and more' }));
    expect(screen.getByRole('menuitem', { name: 'Files and folders' })).toBeEnabled();
    await user.click(screen.getByRole('menuitem', { name: 'Files and folders' }));

    await waitFor(() => expect(uploadAttachment).toHaveBeenCalledWith(
      'session-attachment',
      expect.objectContaining({ name: 'notes.txt', type: 'text/plain', size: 5 }),
      'notes.txt',
    ));
    const chip = await within(screen.getByRole('textbox')).findByText('notes.txt');
    // 2026-09-10 owner call: a plain chip click does nothing — hovering
    // previews the attachment popover (no thumbnail for text files).
    await user.click(chip);
    expect(document.querySelector('.ref-pop')).toBeNull();
    await user.hover(chip);
    await waitFor(() => expect(document.querySelector('.ref-pop')).not.toBeNull());
    expect(document.querySelector('.ref-pop-thumb')).toBeNull();

    typeInlineComposer(screen.getByRole('textbox'), 'summarize it');
    await user.click(screen.getByRole('button', { name: 'Send' }));

    expect(onSend).toHaveBeenCalledWith('summarize it', expect.objectContaining({
      attachments: [{
        path: '/tmp/gian/attachments/session-attachment/uuid.txt',
        name: 'notes.txt',
        mime: 'text/plain',
        size: 5,
        previewUrl: 'blob:attachment-preview',
      }],
      composerDocument: expect.objectContaining({
        segments: expect.arrayContaining([expect.objectContaining({ label: 'notes.txt' })]),
      }),
    }));
  });

  it('restores uploaded image attachments from the draft after a remount', async () => {
    vi.mocked(uploadAttachment).mockResolvedValue({
      path: '/tmp/gian/attachments/session-attachment/uuid.png',
      name: 'paste-1.png',
      size: 3,
      mime: 'image/png',
    });
    const first = renderComposer();
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, { target: { files: [new File(['img'], 'paste-1.png', { type: 'image/png' })] } });
    expect(await within(screen.getByRole('textbox')).findByText('paste-1.png')).toBeInTheDocument();

    // Switching away unmounts the composer; coming back must restore the chip
    // from the persisted draft. The preview opens on hover (a plain chip
    // click performs no action, 2026-09-10 owner call).
    first.unmount();
    renderComposer();
    await userEvent.hover(await within(screen.getByRole('textbox')).findByText('paste-1.png'));
    await waitFor(() => {
      const img = document.querySelector('.ref-pop-thumb');
      expect(img?.getAttribute('src')).toBe('/api/sessions/session-attachment/attachments/uuid.png');
    });
    expect(screen.getAllByText('paste-1.png')).not.toHaveLength(0);
  });

  it('a file that is up only after the box is gone is in the draft (v0.8.8)', async () => {
    let up!: (file: Awaited<ReturnType<typeof uploadAttachment>>) => void;
    vi.mocked(uploadAttachment).mockReturnValue(new Promise(resolve => { up = resolve; }));
    const first = renderComposer();
    typeInlineComposer(screen.getByRole('textbox'), 'Look at ');
    fireEvent.change(document.querySelector('input[type="file"]') as HTMLInputElement, { target: { files: [new File(['made up'], 'notes.txt', { type: 'text/plain' })] } });
    await waitFor(() => expect(uploadAttachment).toHaveBeenCalledTimes(1));
    first.unmount();
    await act(async () => { up({ path: '/tmp/gian/attachments/session-attachment/2faac28b-notes.txt', name: '2faac28b-notes.txt', size: 7, mime: 'text/plain' }); });
    renderComposer();
    // Under the name it was picked by, and the box doesn't take the keyboard for it.
    expect(await within(screen.getByRole('textbox')).findByText('notes.txt')).toBeInTheDocument();
    expect(screen.getByRole('textbox').textContent).toContain('Look at');
    expect(document.activeElement).toBe(document.body);
  });

  it('injects a completed screenshot into the exact mounted Composer and focuses it', async () => {
    renderComposer();
    const textbox = screen.getByRole('textbox');
    expect(textbox).not.toHaveFocus();

    act(() => injectComposerAttachment(SESSION.id, {
      path: '/tmp/gian/attachments/session-attachment/captured.png',
      name: 'screenshot.png',
      mime: 'image/png',
      size: 128,
    }));

    expect(await within(textbox).findByText('screenshot.png')).toBeInTheDocument();
    await waitFor(() => expect(textbox).toHaveFocus());
    const persisted = JSON.parse(
      localStorage.getItem(`gian.composer.draft.v4.${SESSION.id}`) ?? 'null',
    );
    expect(persisted.attachments).toEqual([expect.objectContaining({
      path: '/tmp/gian/attachments/session-attachment/captured.png',
    })]);
  });

  it('clicking an image chip zooms straight to the lightbox when zoom is wired (2026-09-10 owner call)', async () => {
    const zoom = vi.fn();
    const store = createOperationStore();
    render(
      <LocaleProvider locale="en">
        <ImageZoomContext.Provider value={zoom}>
          <OperationStoreProvider store={store}>
            <OperationDispatcherProvider dispatcher={createOperationDispatcher({ store })}>
              <Composer
                session={SESSION}
                executor="claude"
                workspaceId="workspace-1"
                disabled={false}
                running={false}
                onSend={vi.fn()}
                onSendSkill={vi.fn()}
                onStop={vi.fn()}
                onQueueAdd={vi.fn()}
                onSetMode={vi.fn()}
                onSetModel={vi.fn()}
                onSetEffort={vi.fn()}
              />
            </OperationDispatcherProvider>
          </OperationStoreProvider>
        </ImageZoomContext.Provider>
      </LocaleProvider>,
    );
    act(() => injectComposerAttachment(SESSION.id, {
      path: '/tmp/gian/attachments/session-attachment/captured.png',
      name: 'screenshot.png',
      mime: 'image/png',
      size: 128,
    }));
    await userEvent.click(await within(screen.getByRole('textbox')).findByText('screenshot.png'));
    expect(zoom).toHaveBeenCalled();
    // No popover detour for images.
    expect(document.querySelector('.ref-pop')).toBeNull();
  });

  it('turns a long paste into a persistent inline reference and sends it separately', async () => {    const user = userEvent.setup();
    const { unmount } = renderComposer();
    const pasted = Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join('\n');
    fireEvent.paste(screen.getByRole('textbox'), {
      clipboardData: { items: [], getData: () => pasted },
    });

    const reference = document.querySelector('.composer-inline-reference[data-reference-type="context"]') as HTMLElement;
    expect(reference).not.toBeNull();
    // 2026-09-10 owner call: hover previews; a plain click does nothing.
    await user.hover(reference);
    expect(await screen.findByText('Pasted text')).toBeInTheDocument();
    expect(screen.getByText(/12 lines/)).toBeInTheDocument();
    expect(screen.getByRole('textbox')).toHaveTextContent(reference.textContent ?? '');

    unmount();
    const second = renderComposer();
    expect(document.querySelector('.composer-inline-reference[data-reference-type="context"]')).not.toBeNull();

    await user.click(screen.getByRole('button', { name: 'Send' }));
    expect(second.onSend).toHaveBeenCalledWith('', expect.objectContaining({
      contextItems: [expect.objectContaining({
        type: 'pastedText',
        text: pasted,
        lineCount: 12,
      })],
      composerDocument: expect.objectContaining({
        segments: expect.arrayContaining([expect.objectContaining({ referenceType: 'context' })]),
      }),
    }));
  });

  it('previews a reference chip on hover — delayed open, plain click is a no-op (2026-09-10)', () => {
    renderComposer();
    const pasted = Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join('\n');
    fireEvent.paste(screen.getByRole('textbox'), {
      clipboardData: { items: [], getData: () => pasted },
    });
    const chip = document.querySelector('.composer-inline-reference[data-reference-type="context"]') as HTMLElement;
    expect(chip).not.toBeNull();

    vi.useFakeTimers();
    try {
      // Hover opens after the delay, not instantly.
      fireEvent.mouseOver(chip);
      expect(screen.queryByText('Pasted text')).toBeNull();
      act(() => { vi.advanceTimersByTime(350); });
      expect(screen.getByText('Pasted text')).toBeInTheDocument();
      // A plain click performs no action (preview stays hover-driven).
      fireEvent.click(chip);
      expect(screen.getByText('Pasted text')).toBeInTheDocument();
      // Leaving the chip closes the hover-opened preview.
      fireEvent.mouseOut(chip);
      act(() => { vi.advanceTimersByTime(250); });
      expect(screen.queryByText('Pasted text')).toBeNull();
      // Clicking while nothing is open still opens nothing.
      fireEvent.click(chip);
      act(() => { vi.advanceTimersByTime(300); });
      expect(screen.queryByText('Pasted text')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('hydrates a selected-text card into a fixed Side Chat composer without auto-sending', async () => {
    const user = userEvent.setup();
    const sideChatSession = { ...SESSION, id: 'sc_selected_text' };
    const contextItem = {
      type: 'pastedText' as const,
      id: 'selected-context',
      text: 'exact selected response',
      lineCount: 1,
      byteSize: 23,
    };
    expect(injectComposerContextItems(sideChatSession.id, [contextItem])).toBe(true);

    const { onSend } = renderComposer({ session: sideChatSession, variant: 'fixed' });
    expect(screen.getByText('exact selected response')).toBeInTheDocument();
    expect(onSend).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Send' }));
    expect(onSend).toHaveBeenCalledWith('', expect.objectContaining({
      contextItems: [contextItem],
      composerDocument: expect.objectContaining({
        segments: expect.arrayContaining([expect.objectContaining({ id: 'selected-context' })]),
      }),
    }));
  });

  it('restores, expands, and sends a Browser element context card', async () => {
    const user = userEvent.setup();
    const contextItem = {
      type: 'browserElement' as const,
      id: 'browser-context',
      pageUrl: 'https://example.com/settings',
      pageTitle: 'Settings',
      tagName: 'button',
      selector: 'button[data-testid="save"]',
      role: 'button',
      name: 'Save',
      attributes: { 'data-testid': 'save' },
      contentOmitted: false,
      snippet: '<button data-testid="save">Save</button>',
    };
    expect(injectComposerContextItems(SESSION.id, [contextItem])).toBe(true);

    const { onSend } = renderComposer();
    // 2026-09-10 owner call: hovering the chip opens the floating preview
    // card with the capture details (a plain click is a no-op).
    await user.hover(screen.getByText('Save'));
    expect(await screen.findByText('Browser element')).toBeInTheDocument();
    expect(screen.getByText('button[data-testid="save"]')).toBeInTheDocument();
    expect(screen.getByText(/https:\/\/example.com\/settings/)).toBeInTheDocument();
    expect(screen.getByText(/<button data-testid="save">Save<\/button>/)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Send' }));
    expect(onSend).toHaveBeenCalledWith('', expect.objectContaining({
      contextItems: [contextItem],
      composerDocument: expect.objectContaining({
        segments: expect.arrayContaining([expect.objectContaining({ id: 'browser-context' })]),
      }),
    }));
  });

  it('starts a Desktop screenshot from the add menu when the bridge supports it', async () => {
    const user = userEvent.setup();
    desktopScreenshotAvailable.current = true;
    screenshotStartMock.mockResolvedValue({ ok: true });
    renderComposer();

    await user.click(screen.getByRole('button', { name: 'Add files and more' }));
    await user.click(screen.getByRole('menuitem', { name: 'Screenshot' }));

    await waitFor(() => expect(screenshotStartMock).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('menuitem', { name: 'Files and folders' })).toBeNull();
  });

  it('hides the screenshot menu item when the bridge has no screenshot API', async () => {
    const user = userEvent.setup();
    renderComposer();

    await user.click(screen.getByRole('button', { name: 'Add files and more' }));

    expect(screen.getByRole('menuitem', { name: 'Files and folders' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'Screenshot' })).toBeNull();
  });

  it('surfaces the busy error when a screenshot is already in progress', async () => {
    const user = userEvent.setup();
    desktopScreenshotAvailable.current = true;
    screenshotStartMock.mockResolvedValue({ ok: false, error: 'busy' });
    renderComposer();

    await user.click(screen.getByRole('button', { name: 'Add files and more' }));
    await user.click(screen.getByRole('menuitem', { name: 'Screenshot' }));

    expect(await screen.findByText('A screenshot is already in progress.')).toBeInTheDocument();
  });

  it('adds a folder as a path-only context item', async () => {
    const user = userEvent.setup();
    pickResourcesMock.mockResolvedValue({
      resources: [{ type: 'folder', path: '/tmp/example-folder', name: 'example-folder' }],
      rejectedFiles: [],
    });
    const { onSend } = renderComposer();

    await user.click(screen.getByRole('button', { name: 'Add files and more' }));
    await user.click(screen.getByRole('menuitem', { name: 'Files and folders' }));
    // Its chip in the words, and its card under them, as a file has.
    expect(await screen.findAllByText('example-folder')).toHaveLength(2);
    expect(within(screen.getByTestId('composer-files')).getByText('example-folder').closest('.imc-card')).toHaveTextContent('Folder · /tmp');
    const textbox = screen.getByRole('textbox');
    const editor = (textbox as HTMLElement & { __lexicalEditor?: LexicalEditor }).__lexicalEditor;
    expect(editor).toBeTruthy();
    act(() => {
      (textbox as HTMLElement).focus();
      editor!.update(() => $getRoot().selectEnd(), { discrete: true });
    });
    // Two-step delete: the first Backspace splices the trailing space and
    // selects the chip, the second deletes it.
    act(() => editor!.dispatchCommand(
      KEY_BACKSPACE_COMMAND,
      new KeyboardEvent('keydown', { key: 'Backspace' }),
    ));
    await waitFor(() => expect(textbox.querySelector('[data-reference-id]')).toHaveClass('is-selected'));
    act(() => editor!.dispatchCommand(
      KEY_BACKSPACE_COMMAND,
      new KeyboardEvent('keydown', { key: 'Backspace' }),
    ));
    await waitFor(() => expect(screen.queryByText('example-folder')).toBeNull());
    act(() => editor?.dispatchCommand(UNDO_COMMAND, undefined));
    // Hover previews the folder chip (a plain click is a no-op, 2026-09-10).
    await user.hover(await screen.findByText('example-folder'));
    await waitFor(() => expect(screen.getByText('/tmp/example-folder')).toBeInTheDocument());

    await user.click(screen.getByRole('button', { name: 'Send' }));
    expect(onSend).toHaveBeenCalledWith('', expect.objectContaining({
      contextItems: [expect.objectContaining({
        type: 'folder',
        path: '/tmp/example-folder',
        name: 'example-folder',
      })],
      composerDocument: expect.objectContaining({
        segments: expect.arrayContaining([expect.objectContaining({ referenceType: 'context' })]),
      }),
    }));
  });

  it('uploads an oversized paste as a text file instead of a context card', async () => {
    vi.mocked(uploadAttachment).mockResolvedValue({
      path: '/tmp/gian/attachments/session-attachment/pasted.txt',
      name: 'pasted.txt',
      size: 70_000,
      mime: 'text/plain',
    });
    renderComposer();
    const pasted = 'x'.repeat(70_000);
    fireEvent.paste(screen.getByRole('textbox'), {
      clipboardData: { items: [], getData: () => pasted },
    });

    await waitFor(() => expect(uploadAttachment).toHaveBeenCalled());
    expect(screen.queryByText('Pasted text')).not.toBeInTheDocument();
    const uploaded = vi.mocked(uploadAttachment).mock.calls[0]?.[1];
    expect(uploaded).toBeInstanceOf(File);
    expect(uploaded?.type).toBe('text/plain');
  });

  it('dedupes identical image names within one paste batch', async () => {
    vi.mocked(uploadAttachment).mockImplementation((_sessionId, file: File) => Promise.resolve({
      path: `/tmp/gian/attachments/session-attachment/${file.name}`,
      name: file.name,
      size: file.size,
      mime: file.type,
    }));
    renderComposer();
    // Clipboard screenshots arrive unnamed; one batch shares one timestamp.
    const unnamed = () => new File([new Uint8Array([1, 2])], '', { type: 'image/png' });
    fireEvent.paste(screen.getByRole('textbox'), {
      clipboardData: {
        items: [0, 1, 2].map(() => ({ kind: 'file', type: 'image/png', getAsFile: () => unnamed() })),
        getData: () => '',
      },
    });
    await waitFor(() => expect(uploadAttachment).toHaveBeenCalledTimes(3));
    const names = vi.mocked(uploadAttachment).mock.calls.map(call => (call[1] as File).name);
    // Unnamed files get fabricated paste-<ts> names; every name is unique
    // even when several land in the same millisecond.
    expect(new Set(names).size).toBe(3);
    for (const name of names) expect(name).toMatch(/^paste-.+\.png$/);
  });

  it('takes any pasted file, not only a picture (v0.8.5)', async () => {
    vi.mocked(uploadAttachment).mockImplementation((_sessionId, file: Blob, name: string) => Promise.resolve({ path: `/tmp/gian/${name}`, name, size: file.size, mime: file.type }));
    renderComposer();
    fireEvent.paste(screen.getByRole('textbox'), {
      clipboardData: {
        items: [{ kind: 'file', type: 'application/pdf', getAsFile: () => new File(['%PDF-'], 'Release plan.pdf', { type: 'application/pdf' }) }],
        files: [], types: ['Files'], getData: () => '',
      },
    });
    await waitFor(() => expect(uploadAttachment).toHaveBeenCalledTimes(1));
    expect(vi.mocked(uploadAttachment).mock.calls[0]![2]).toBe('Release plan.pdf');
    // Its card says what it is; its place among the words is kept.
    await waitFor(() => expect(document.querySelector('.composer-files')).toHaveTextContent('PDF · 5 B'));
    expect(within(screen.getByRole('textbox')).getByText('Release plan.pdf')).toBeInTheDocument();
  });

  it('says in the card why a file did not arrive, and sends without it once it is taken out (v0.8.5)', async () => {
    vi.mocked(uploadAttachment).mockRejectedValue(new Error('This file is too large.'));
    const { onSend } = renderComposer();
    typeInlineComposer(screen.getByRole('textbox'), 'Look at this');
    fireEvent.paste(screen.getByRole('textbox'), {
      clipboardData: {
        items: [{ kind: 'file', type: 'video/mp4', getAsFile: () => new File(['x'], 'demo.mp4', { type: 'video/mp4' }) }],
        files: [], types: ['Files'], getData: () => '',
      },
    });
    const files = () => document.querySelector<HTMLElement>('.composer-files');
    await waitFor(() => expect(within(files()!).getByRole('alert')).toHaveTextContent('This file is too large.'));
    fireEvent.click(within(files()!).getByRole('button', { name: /remove.*demo\.mp4/i }));
    await waitFor(() => expect(files()).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(onSend).toHaveBeenCalledWith('Look at this', undefined);
  });

  describe('a file has its chip in the words and its card under them, and they are one (v0.8.5)', () => {
    const editorOf = (box: HTMLElement) => (box as HTMLElement & { __lexicalEditor: LexicalEditor }).__lexicalEditor;
    const cards = () => [...document.querySelectorAll('.composer-files [data-testid^="composer-file-"]')].filter(card => !card.getAttribute('data-testid')!.endsWith('-remove'));
    const chips = () => [...screen.getByRole('textbox').querySelectorAll('.composer-inline-reference')];
    async function withFile() {
      vi.mocked(uploadAttachment).mockImplementation((_sessionId, file: Blob, name: string) => Promise.resolve({ path: `/tmp/gian/${name}`, name, size: file.size, mime: file.type }));
      const made = renderComposer();
      const box = screen.getByRole('textbox');
      typeInlineComposer(box, 'so far:');
      fireEvent.paste(box, { clipboardData: { items: [{ kind: 'file', type: 'application/pdf', getAsFile: () => new File(['%PDF-'], 'plan.pdf', { type: 'application/pdf' }) }], files: [], types: ['Files'], getData: () => '' } });
      await waitFor(() => expect(cards()).toHaveLength(1));
      await waitFor(() => expect(cards()[0]).toHaveAttribute('data-state', 'ready'));
      return { ...made, box };
    }
    const undo = async (box: HTMLElement) => { await act(async () => { editorOf(box).dispatchCommand(UNDO_COMMAND, undefined); }); };

    it('stands behind the words with a space between them', async () => {
      const { box } = await withFile();
      expect(box.textContent).toMatch(/^so far: .*plan\.pdf/);
    });

    it.each([
      ['the card', async () => fireEvent.click(screen.getByTestId(/^composer-file-.*-remove$/))],
      // The first Backspace takes the space behind it and chooses it, the second takes it out.
      ['the chip', async (box: HTMLElement) => {
        await act(async () => { box.focus(); editorOf(box).update(() => { $getRoot().selectEnd(); }, { discrete: true }); });
        for (let key = 0; key < 2; key += 1) await act(async () => { editorOf(box).dispatchCommand(KEY_BACKSPACE_COMMAND, new KeyboardEvent('keydown', { key: 'Backspace' })); });
      }],
    ])('taken out by %s, both are gone, and undo brings both back with the file', async (_which, remove) => {
      const { box, onSend } = await withFile();
      await remove(box);
      expect([cards().length, chips().length]).toEqual([0, 0]);
      await undo(box);
      expect([cards().length, chips().length]).toEqual([1, 1]);
      fireEvent.click(screen.getByRole('button', { name: 'Send' }));
      expect(onSend).toHaveBeenCalledWith('so far:', expect.objectContaining({ attachments: [expect.objectContaining({ path: '/tmp/gian/plan.pdf' })] }));
    });

    it('one that was taken out is neither sent nor kept', async () => {
      const { onSend } = await withFile();
      fireEvent.click(screen.getByTestId(/^composer-file-.*-remove$/));
      expect(JSON.parse(localStorage.getItem(`gian.composer.draft.v4.${SESSION.id}`)!)).toMatchObject({ attachments: [] });
      fireEvent.click(screen.getByRole('button', { name: 'Send' }));
      expect(onSend).toHaveBeenCalledWith('so far:', undefined);
    });
  });

  it('dedupes a pasted image name against an already staged one', async () => {
    vi.mocked(uploadAttachment).mockImplementation((_sessionId, file: File) => Promise.resolve({
      path: `/tmp/gian/attachments/session-attachment/${file.name}`,
      name: file.name,
      size: file.size,
      mime: file.type,
    }));
    renderComposer();
    const pasteOne = () => fireEvent.paste(screen.getByRole('textbox'), {
      clipboardData: {
        items: [{ kind: 'file', type: 'image/png', getAsFile: () => new File([new Uint8Array([1])], 'image.png', { type: 'image/png' }) }],
        getData: () => '',
      },
    });
    pasteOne();
    await waitFor(() => expect(uploadAttachment).toHaveBeenCalledTimes(1));
    pasteOne();
    await waitFor(() => expect(uploadAttachment).toHaveBeenCalledTimes(2));
    const names = vi.mocked(uploadAttachment).mock.calls.map(call => (call[1] as File).name);
    expect(names).toEqual(['image.png', 'image-2.png']);
  });

  it('sends image chips labelled image<N> by document position; files keep their names', async () => {
    const user = userEvent.setup();
    const { onSend } = renderComposer();
    act(() => injectComposerAttachment(SESSION.id, {
      path: '/tmp/gian/attachments/session-attachment/notes.txt',
      name: 'notes.txt', mime: 'text/plain', size: 5,
    }));
    act(() => injectComposerAttachment(SESSION.id, {
      path: '/tmp/gian/attachments/session-attachment/one.png',
      name: 'one.png', mime: 'image/png', size: 3,
    }));
    act(() => injectComposerAttachment(SESSION.id, {
      path: '/tmp/gian/attachments/session-attachment/two.png',
      name: 'two.png', mime: 'image/png', size: 3,
    }));
    await within(screen.getByRole('textbox')).findByText('two.png');

    await user.click(screen.getByRole('button', { name: 'Send' }));

    // N counts EVERY attachment reference in document order — the same N the
    // Host compile emits as [Attached resource N]. Only the labels change;
    // the stored/uploaded files keep their original names.
    expect(onSend).toHaveBeenCalledWith('', expect.objectContaining({
      attachments: [
        expect.objectContaining({ name: 'notes.txt' }),
        expect.objectContaining({ name: 'one.png' }),
        expect.objectContaining({ name: 'two.png' }),
      ],
      composerDocument: expect.objectContaining({
        segments: expect.arrayContaining([
          expect.objectContaining({ referenceType: 'attachment', label: 'notes.txt' }),
          expect.objectContaining({ referenceType: 'attachment', label: 'image2' }),
          expect.objectContaining({ referenceType: 'attachment', label: 'image3' }),
        ]),
      }),
    }));
  });

  it('pre-send image popover shows the attachment number the chip will carry', async () => {
    const user = userEvent.setup();
    renderComposer();
    act(() => injectComposerAttachment(SESSION.id, {
      path: '/tmp/gian/attachments/session-attachment/notes.txt',
      name: 'notes.txt', mime: 'text/plain', size: 5,
    }));
    act(() => injectComposerAttachment(SESSION.id, {
      path: '/tmp/gian/attachments/session-attachment/shot.png',
      name: 'shot.png', mime: 'image/png', size: 3,
    }));
    const chip = await within(screen.getByRole('textbox')).findByText('shot.png');

    await user.hover(chip);
    await waitFor(() => expect(document.querySelector('.ref-pop')).not.toBeNull());
    expect(screen.getByTestId('composer-attachment-number')).toHaveTextContent('2');
    expect(document.querySelector('.ref-pop-title')).toHaveTextContent('image2 · shot.png');
  });
});

describe('a file of the session’s own Files, dropped on the chat (v0.8.5)', () => {
  // What a browser carries during the drag of a row: words, no file.
  const carried = () => ({ types: ['application/x-gian-open'], files: [], items: [], effectAllowed: 'all', dropEffect: 'none', setData: vi.fn() });
  const drop = (row: string, on: HTMLElement) => {
    const dataTransfer = carried();
    const from = screen.getAllByText(row).find(element => element.matches('[data-opens]'))!;
    fireEvent.dragStart(from, { dataTransfer });
    const taken = !fireEvent.dragOver(on, { dataTransfer });
    const shown = document.querySelector('.composer-drop') !== null;
    fireEvent.drop(on, { dataTransfer });
    fireEvent.dragEnd(from, { dataTransfer });
    return { taken, shown, effect: dataTransfer.dropEffect };
  };
  let stop = () => {};
  beforeEach(() => { localStorage.clear(); stop = watchOpenGestures(window); });
  afterEach(() => stop());
  const files = (
    <>
      <div data-files-root="/home/demo/shop/">
        <button type="button" data-file-path="src/cart.ts" {...OPENS}>cart.ts</button>
        <button type="button" {...OPENS}>A chat</button>
      </div>
      <button type="button" data-file-path="/home/demo/shop-old/plan.md" {...OPENS}>plan.md</button>
    </>
  );

  it('becomes the chip that @ makes, once; what isn’t a file isn’t taken', async () => {
    const { onSend } = renderComposer({ workingTree: { id: 'ws:shop', path: '/home/demo/shop' } });
    render(files);
    const box = screen.getByRole('textbox');
    expect(drop('A chat', box)).toEqual({ taken: false, shown: false, effect: 'none' });
    expect(drop('cart.ts', box)).toEqual({ taken: true, shown: true, effect: 'copy' });
    expect(await within(box).findByText('cart.ts')).toBeInTheDocument();
    expect(document.querySelector('.composer-drop')).toBeNull();
    drop('cart.ts', box);
    typeInlineComposer(box, 'why so slow?');
    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    const [, options] = onSend.mock.calls[0]!;
    expect(options.contextItems).toEqual([{ type: 'file', id: expect.any(String), path: '/home/demo/shop/src/cart.ts', name: 'cart.ts' }]);
    expect(options.composerDocument.segments.filter((part: { type: string }) => part.type === 'reference')).toEqual([
      expect.objectContaining({ id: options.contextItems[0].id, referenceType: 'context', kind: 'file', label: 'cart.ts' })]);
  });

  it('from another folder it says why it can’t come along', async () => {
    renderComposer({ workingTree: { id: 'ws:shop', path: '/home/demo/shop' } });
    render(files);
    drop('plan.md', screen.getByRole('textbox'));
    expect(await screen.findByText('Only a file of this session’s folder can go in its message')).toBeInTheDocument();
    expect(within(screen.getByRole('textbox')).queryByText('plan.md')).toBeNull();
  });

  it('a chat without a folder doesn’t take it', () => {
    renderComposer();
    render(files);
    expect(drop('cart.ts', screen.getByRole('textbox'))).toEqual({ taken: false, shown: false, effect: 'none' });
  });
});
