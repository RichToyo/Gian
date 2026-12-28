// v0.8.5: the one menu that opens while you type, for people, commands and
// emoji, in a conversation and in a session. What it must never do: jump,
// open where nobody asked for it, or put in something that was not on screen.
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useMemo } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { InlineComposerEditor } from '../src/components/composer/InlineComposerEditor.js';
import type { ComposerFileOption } from '../src/components/composer/capabilities.js';
import { loadEmoji } from '../src/components/composer/emoji.js';
import { clearScopeMemory, scopeKey, useScopeComposer, type ScopeSend } from '../src/conversations/scope-memory.js';
import type { ConversationActor } from '../src/conversations/shared-types.js';
import { ImComposer } from '../src/im-composer/ImComposer.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { backspace, press, typeInlineComposer } from './inline-composer-test-utils.js';

beforeAll(async () => {
  Element.prototype.scrollIntoView ??= function scrollIntoView() {};
  await loadEmoji();
});
beforeEach(() => localStorage.clear());
afterEach(() => clearScopeMemory());

const bot = (id: string, name: string, more: Partial<ConversationActor> = {}) => ({ kind: 'bot', id, name, ...more }) as ConversationActor;
const BOTS = [bot('inbox', 'Inbox'), bot('inbox2', 'Inbox Two'), bot('captain', 'Release Captain'),
  bot('far', 'Scout', { remote: { environmentId: 'e', environmentName: 'Studio', remoteBotId: 'far', connected: false } })];
function Room({ deliver, bots }: { deliver: (input: ScopeSend) => Promise<unknown>; bots: readonly ConversationActor[] }) {
  const composer = useScopeComposer(scopeKey('build', null), deliver);
  const members = useMemo(() => bots, [bots]);
  return <ImComposer composer={composer} upload={null} placeholder="Message" testId="room" retryTestId="retry" failedLabel="" sendLabel="Send" retryLabel="" mentionBots={members} />;
}
function room(bots: readonly ConversationActor[] = BOTS) {
  const deliver = vi.fn<(input: ScopeSend) => Promise<unknown>>(async () => undefined);
  render(<LocaleProvider locale="en"><Room deliver={deliver} bots={bots} /></LocaleProvider>);
  return { box: screen.getByTestId('room-input'), sent: () => deliver.mock.calls.map(([input]) => [input.text, input.mentionedBotIds]) };
}
const rows = () => [...document.querySelectorAll<HTMLElement>('.suggest [role="option"]')].map(row => row.querySelector('.suggest-title')!.textContent);
const marked = () => document.querySelector('.suggest [aria-selected="true"] .suggest-title')?.textContent ?? null;
const key = (box: HTMLElement, name: string, init: KeyboardEventInit = {}) => act(() => press(box, name, init));

describe('people', () => {
  it('are found by any part of their name, also over a space, and the whole name goes in', () => {
    const { box } = room();
    typeInlineComposer(box, 'Hi @');
    expect(rows()).toEqual(['Inbox', 'Inbox Two', 'Release Captain', 'Scout']);
    typeInlineComposer(box, 'release c');
    expect(rows()).toEqual(['Release Captain']);
    key(box, 'Tab');
    expect(box.textContent).toBe('Hi @Release Captain ');
    expect(document.querySelector('.suggest')).toBeNull();
  });

  it('say where they are, and when they can’t be reached', () => {
    const { box } = room();
    typeInlineComposer(box, '@sc');
    expect(screen.getByTestId('mention-option-far')).toHaveTextContent('Studio is offline');
  });

  it('once picked, the words behind the name are only words, also when a longer name starts like them', async () => {
    const { box, sent } = room();
    typeInlineComposer(box, '@inbox');
    key(box, 'Enter');
    typeInlineComposer(box, 'Two');
    expect(box.textContent).toBe('@Inbox Two');
    expect(document.querySelector('.suggest')).toBeNull();
    key(box, 'Enter');
    await waitFor(() => expect(sent()).toEqual([['@Inbox Two', ['inbox']]]));
  });

  it('nobody who was not on screen yet: written in one go with Enter, the words go out', async () => {
    const { box, sent } = room();
    act(() => { typeInlineComposer(box, 'Hi @scout'); press(box, 'Enter'); });
    await waitFor(() => expect(sent()).toEqual([['Hi @scout', []]]));
  });

  it('the button @ opens the list, with a space after the word before it', () => {
    const { box } = room();
    typeInlineComposer(box, 'ask');
    fireEvent.click(screen.getByTestId('room-at'));
    expect(box.textContent).toBe('ask @');
    expect(rows()).toHaveLength(4);
  });

  it('a new @ asks again, also in the same place', () => {
    const { box } = room();
    typeInlineComposer(box, '@inbox');
    key(box, 'Enter');
    backspace(box, box.textContent!.length);
    typeInlineComposer(box, '@');
    expect(rows()).toHaveLength(4);
  });

  it('are not asked for inside a word or an address', () => {
    const { box } = room();
    typeInlineComposer(box, 'write to me@inb');
    expect(document.querySelector('.suggest')).toBeNull();
    typeInlineComposer(box, ' (@inb');
    expect(rows()).toEqual(['Inbox', 'Inbox Two']);
  });
});

describe('the keys', () => {
  it('↓ and ↑ go round, Escape closes until you type on, Shift+Enter is a new line', () => {
    const { box, sent } = room();
    typeInlineComposer(box, '@');
    expect(marked()).toBe('Inbox');
    key(box, 'ArrowUp');
    expect(marked()).toBe('Scout');
    key(box, 'ArrowDown');
    key(box, 'ArrowDown');
    expect(marked()).toBe('Inbox Two');
    key(box, 'Escape');
    expect(document.querySelector('.suggest')).toBeNull();
    typeInlineComposer(box, 'in');
    expect(marked()).toBe('Inbox');
    key(box, 'Enter', { shiftKey: true });
    expect(box.textContent).toContain('@in');
    expect(sent()).toEqual([]);
  });

  it('⌘Enter sends, whatever the menu shows', async () => {
    const { box, sent } = room();
    typeInlineComposer(box, 'ask @in');
    expect(marked()).toBe('Inbox');
    key(box, 'Enter', { metaKey: true });
    await waitFor(() => expect(sent()).toEqual([['ask @in', []]]));
  });

  it('Enter does nothing to a word that is still being composed', () => {
    const { box, sent } = room();
    typeInlineComposer(box, '@in');
    key(box, 'Enter', { isComposing: true });
    key(box, 'Enter', { keyCode: 229 } as KeyboardEventInit);
    expect(box.textContent).toBe('@in');
    expect(sent()).toEqual([]);
  });

  it('the box says which row they are on', () => {
    const { box } = room();
    typeInlineComposer(box, '@in');
    const list = screen.getByRole('listbox', { name: 'In this conversation' });
    expect(box).toHaveAttribute('aria-controls', list.id);
    expect(box).toHaveAttribute('aria-expanded', 'true');
    expect(box.getAttribute('aria-activedescendant')).toBe(within(list).getAllByRole('option')[0]!.id);
    key(box, 'Escape');
    expect(box).not.toHaveAttribute('aria-controls');
    expect(box).not.toHaveAttribute('aria-activedescendant');
  });

  it('a list that changes under a resting pointer chooses nothing; a moving one does', () => {
    const { box } = room();
    typeInlineComposer(box, '@');
    fireEvent.pointerEnter(screen.getByTestId('mention-option-captain'));
    expect(marked()).toBe('Inbox');
    fireEvent.pointerMove(screen.getByTestId('mention-option-captain'));
    expect(marked()).toBe('Release Captain');
    fireEvent.pointerDown(document.body);
    expect(document.querySelector('.suggest')).toBeNull();
  });
});

describe('emoji after ":"', () => {
  /** The file with their names is there; it answers in a moment. */
  const settle = () => act(async () => { await Promise.resolve(); });

  it('open with two letters at the start or after a space, and only there', async () => {
    const { box } = room();
    for (const [text, open] of [[':t', false], [':ta', true], ['foo:ta', false], ['10:30', false], ['see https://ta', false], ['well :ta', true], ['well (:ta', false]] as const) {
      backspace(box, box.textContent!.length);
      typeInlineComposer(box, text);
      await settle();
      expect([text, document.querySelector('.suggest') !== null]).toEqual([text, open]);
    }
  });

  it('go in as the emoji itself', async () => {
    const { box, sent } = room();
    typeInlineComposer(box, 'Shipped :tada');
    await settle();
    expect(marked()).toBe('party popper');
    key(box, 'Enter');
    expect(box.textContent).toBe('Shipped 🎉 ');
    expect(sent()).toEqual([]);
  });
});

describe('a list that comes later (files)', () => {
  const file = (name: string): ComposerFileOption => ({ path: `/repo/${name}`, relPath: name, name });
  function session() {
    const waiting = new Map<string, (files: ComposerFileOption[]) => void>();
    const picked = vi.fn();
    const submit = vi.fn();
    render(
      <LocaleProvider locale="en">
        <InlineComposerEditor initialDocument={{ version: 1, segments: [] }} placeholder="Message" onChange={() => {}} onFileReference={picked}
                              onFileQuery={query => new Promise(resolve => { waiting.set(query, resolve); })}
                              onKeyDown={event => { if (event.key !== 'Enter') return false; submit(); return true; }} />
      </LocaleProvider>,
    );
    return { box: screen.getByRole('textbox'), picked, submit, answer: (query: string, ...names: string[]) => act(async () => { waiting.get(query)!(names.map(file)); }) };
  }

  it('keeps the rows on screen until the new ones are there, and never goes back to older ones', async () => {
    const { box, answer } = session();
    typeInlineComposer(box, '@a');
    await answer('a', 'app.ts', 'api.ts');
    expect(rows()).toEqual(['app.ts', 'api.ts']);
    typeInlineComposer(box, 'p');
    expect(rows()).toEqual(['app.ts', 'api.ts']);
    typeInlineComposer(box, 'i');
    await answer('api', 'api.ts');
    expect(rows()).toEqual(['api.ts']);
    await answer('ap', 'app.ts', 'api.ts');
    expect(rows()).toEqual(['api.ts']);
  });

  it('Enter before the new rows are there puts none of the old ones in', async () => {
    const { box, answer, picked, submit } = session();
    typeInlineComposer(box, '@a');
    await answer('a', 'app.ts');
    typeInlineComposer(box, 'pi');
    key(box, 'Enter');
    expect(picked).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    await answer('api', 'api.ts');
    key(box, 'Enter');
    expect(picked).toHaveBeenCalledWith(expect.objectContaining({ name: 'api.ts' }));
  });

  it('with nothing found, Enter is Enter again', async () => {
    const { box, answer, submit } = session();
    typeInlineComposer(box, '@zz');
    await answer('zz');
    expect(document.querySelector('.suggest')).toHaveTextContent('No matching files');
    key(box, 'Enter');
    expect(submit).toHaveBeenCalledTimes(1);
  });
});
