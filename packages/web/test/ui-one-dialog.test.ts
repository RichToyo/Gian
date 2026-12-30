/**
 * One dialog, one toast, one set of fields, notices and empty states (v0.8.5):
 * src/ui draws them, styles/overlays.css and fields.css paint them, and no
 * page brings a frame, a field or a layer of its own again. Reads the source.
 */
import { readdirSync, readFileSync } from 'node:fs';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const all = readdirSync('src', { recursive: true, encoding: 'utf8' }).map(name => name.replaceAll('\\', '/')).sort();
const files = all.filter(name => /\.tsx$/.test(name) && !name.startsWith('ui/'));
const sheets = all.filter(name => name.endsWith('.css'));
const read = (name: string) => readFileSync(`src/${name}`, 'utf8');
const rules = (name: string) => [...read(name).replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selector, body]) => ({ selector: selector!.trim().replace(/\s+/g, ' '), body: body!.trim().replace(/\s+/g, ' ') }));

type Tag = ts.JsxOpeningElement | ts.JsxSelfClosingElement;
/** Each element of the pages, with its attributes as they are written. */
const tags = files.flatMap(file => {
  const source = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found: { file: string; name: string; has: (attribute: string) => string | null }[] = [];
  const walk = (node: ts.Node) => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag: Tag = node;
      found.push({ file, name: tag.tagName.getText(), has: attribute => {
        const one = tag.attributes.properties.find(property => ts.isJsxAttribute(property) && property.name.getText() === attribute);
        return one && ts.isJsxAttribute(one) ? one.initializer?.getText() ?? 'true' : null;
      } });
    }
    ts.forEachChild(node, walk);
  };
  walk(source);
  return found;
});
const count = (list: string[]) => Object.fromEntries([...new Set(list)].sort().map(name => [name, list.filter(other => other === name).length]));

describe('frames', () => {
  it('nothing else is a dialog, but for what opens on the page without a veil', () => {
    const own = tags.filter(tag => /^[a-z]/.test(tag.name) && (/dialog/.test(tag.has('role') ?? '') || tag.has('aria-modal') || tag.name === 'dialog'));
    expect(own.map(tag => tag.file)).toEqual([
      // The search lies on its field and has no veil. A picture fills the window.
      'components/CommandPalette.tsx',
      'components/ImageLightbox.tsx',
      // Small ones at what opened them: emoji, the connection, a bot, a folder's path, a translation.
      'components/composer/EmojiPicker.tsx',
      'components/shell/StatusChips.tsx',
      'conversations/BotProfile.tsx',
      'panels8/FolderBar.tsx',
      'transcript/TranscriptSelectionActions.tsx',
    ]);
  });

  it('no page paints a veil: a ground over the whole window', () => {
    expect(sheets.flatMap(sheet => rules(sheet).filter(({ selector, body }) => /position: fixed/.test(body) && /inset: 0/.test(body) && /background/.test(body) && !/transparent|none/.test(/background[^;]*/.exec(body)![0])).map(({ selector }) => `${sheet} ${selector}`)).sort()).toEqual(['styles/gian-v2.css .img-lightbox', 'styles/overlays.css .ui-scrim']);
  });

  it('nobody asks with the browser’s own boxes', () => {
    const own = all.filter(name => /\.tsx?$/.test(name)).filter(name => /(?<![\w.])(?:window\.)?(?:alert|prompt)\(|window\.confirm\(/.test(read(name).replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '')));
    expect(own).toEqual([]);
  });
});

describe('fields', () => {
  it('a page has no select, box to tick or line of text of its own', () => {
    const own = tags.filter(tag => tag.name === 'select' || tag.name === 'textarea' || (/^(?:input|LiveInput)$/.test(tag.name) && !/hidden|file|range|color/.test(tag.has('type') ?? '')));
    expect(count(own.map(tag => `${tag.file} ${tag.name}`))).toEqual({
      // Written where the thing itself stands: its title, an address, a path.
      'components/BrowserPanel.tsx LiveInput': 1,
      'panels8/FolderBar.tsx LiveInput': 1,
      'views/new-session-view.tsx input': 1,
      // Part of something larger: the search, the emoji picker, the composer's menus, chips to type in, a source.
      'agents/ArgsEditor.tsx input': 1,
      'bots/BotMemoryTab.tsx textarea': 1,
      'components/CommandPalette.tsx LiveInput': 1,
      'components/composer/EmojiPicker.tsx LiveInput': 1,
      'components/composer/composer-options.tsx input': 1,
      // Pictures to pick one of.
      'connectors8/connector-parts.tsx input': 1,
    });
  });
});

describe('notices, toasts and empty states', () => {
  it('no sheet paints a second toast or the ground of an error', () => {
    const boxes = sheets.filter(sheet => !/skins\/|overlays\.css|status\.css/.test(sheet)).flatMap(sheet => rules(sheet)
      .filter(({ body }) => /background(?:-color)?: var\(--(?:danger|warn|ok|info)-soft\)/.test(body) && /border-radius/.test(body) && /padding/.test(body)).map(({ selector }) => `${sheet} ${selector}`));
    expect(boxes).toEqual([]);
  });
});

describe('layers', () => {
  it('are in order once, in sizes.css; no sheet has a number of its own that lies over the page', () => {
    const own = sheets.flatMap(sheet => rules(sheet).filter(({ body }) => Number(/z-index: (-?\d+)/.exec(body)?.[1] ?? 0) >= 100).map(({ selector }) => `${sheet} ${selector}`));
    expect(own).toEqual([]);
    const layers = [...read('styles/sizes.css').matchAll(/--layer-([\w-]+): (\d+);/g)].map(([, name, value]) => [name, Number(value)] as const);
    expect(layers.map(([name]) => name)).toEqual(['drag', 'drop', 'toast', 'over', 'notice', 'tip']);
    expect(layers.map(([, value]) => value)).toEqual(layers.map(([, value]) => value).sort((a, b) => a - b));
  });

  it('nor does the code', () => {
    const own = all.filter(name => /\.tsx?$/.test(name)).filter(name => /zIndex: ['"]?\d{3}/.test(read(name)));
    expect(own).toEqual([]);
  });
});
