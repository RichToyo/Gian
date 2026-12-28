// v0.8.5: the message boxes of bots, sessions, side chats and New Session are for work. They have no
// emoji button, no picker and no list after ":", and no file of theirs brings one in. IM keeps all of
// it (emoji-picker, composer-suggest, im-composer tests).
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { InlineComposerEditor } from '../src/components/composer/InlineComposerEditor.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { press, typeInlineComposer } from './inline-composer-test-utils.js';

/** What a file brings in as soon as it loads, from the app's own files. */
function loadedWith(roots: readonly string[]): Set<string> {
  const seen = new Set<string>(), next = [...roots];
  while (next.length > 0) {
    const file = next.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const [, name] of readFileSync(file, 'utf8').matchAll(/^(?:import|export)\s(?!type\b)(?:[^'";]*?\sfrom\s)?'(\.[^']+)'/gm)) {
      const path = normalize(join(dirname(file), name!)), source = [path.replace(/\.js$/, '.ts'), path.replace(/\.js$/, '.tsx')].find(one => /\.js$/.test(path) && existsSync(one));
      if (source) next.push(source);
    }
  }
  return seen;
}
const emoji = (files: Iterable<string>) => [...files].filter(file => /emoji/i.test(file));

describe('a message box for work', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('brings in nothing of the emoji, wherever it is', () => {
    const boxes = loadedWith(['src/components/Composer.tsx', 'src/components/SideChatDock.tsx', 'src/views/SessionMain.tsx', 'src/views/new-session-view.tsx', 'src/botsv8/BotPage.tsx']);
    expect(boxes.size).toBeGreaterThan(100);
    expect(emoji(boxes)).toEqual([]);
  });

  it('nor does the app as it starts: the picker and the names come with the first use in IM', () => {
    const files = readdirSync('src', { recursive: true, encoding: 'utf8' }).filter(name => /\.tsx?$/.test(name)).map(name => `src/${name}`);
    expect(files.filter(file => /^import (?!type)[^;]*\/(?:EmojiPicker|emoji-list)\.js/m.test(readFileSync(file, 'utf8')))).toEqual([]);
  });

  it('":" is a character like any other, and an emoji that is typed or pasted stays what it is', async () => {
    const written: string[] = [], sent = vi.fn();
    render(
      <LocaleProvider locale="en">
        <InlineComposerEditor initialDocument={{ version: 1, segments: [] }} placeholder="Message" onChange={(_document, words) => written.push(words)}
                              onKeyDown={event => { if (event.key !== 'Enter') return false; sent(); return true; }} />
      </LocaleProvider>,
    );
    const box = screen.getByRole('textbox');
    typeInlineComposer(box, 'Shipped :tada');
    expect(document.querySelector('.suggest')).toBeNull();
    act(() => press(box, 'Enter'));
    expect(sent).toHaveBeenCalledTimes(1);
    expect(written.at(-1)).toBe('Shipped :tada');
    typeInlineComposer(box, ' 🎉');
    fireEvent.paste(box, { clipboardData: { items: [], files: [], types: ['text/plain'], getData: (type: string) => (type === 'text/plain' ? ' 👩🏽‍💻 :+1:' : '') } });
    await waitFor(() => expect(written.at(-1)).toBe('Shipped :tada 🎉 👩🏽‍💻 :+1:'));
  });
});
