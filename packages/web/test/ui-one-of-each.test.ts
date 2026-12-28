/**
 * One component per thing (v0.8.5): buttons, menus and tooltips come from
 * src/ui, and nothing brings an old copy back. This reads the source.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const files = readdirSync('src', { recursive: true, encoding: 'utf8' }).filter(name => /\.tsx?$/.test(name)).map(name => join('src', name));
const styles = readdirSync('src', { recursive: true, encoding: 'utf8' }).filter(name => name.endsWith('.css')).map(name => join('src', name));

/** Frames have their name in it, and no tooltip can lie on the page inside. */
const MAY_HAVE_A_TITLE = new Set(['iframe']);
/** What the shared chat package or the browser draws. */
const isElement = (name: string) => /^[a-z]/.test(name);

function eachNode(file: string, see: (node: ts.Node, at: () => string) => void) {
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const walk = (node: ts.Node) => {
    see(node, () => `${file}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`);
    ts.forEachChild(node, walk);
  };
  walk(source);
}
const nameOf = (property: ts.ObjectLiteralElementLike) => (property.name && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) ? property.name.text : null);
/** Objects written out in `node`, also behind a condition or a spread, but not in a call or a function. */
function literals(node: ts.Node): ts.ObjectLiteralExpression[] {
  if (ts.isObjectLiteralExpression(node)) return [node, ...node.properties.filter(ts.isSpreadAssignment).flatMap(spread => literals(spread.expression))];
  if (ts.isParenthesizedExpression(node)) return literals(node.expression);
  if (ts.isConditionalExpression(node)) return [...literals(node.whenTrue), ...literals(node.whenFalse)];
  if (ts.isBinaryExpression(node)) return [...literals(node.left), ...literals(node.right)];
  return [];
}
const has = (object: ts.ObjectLiteralExpression, name: string) => object.properties.some(property => nameOf(property) === name);

describe('tooltips', () => {
  it('are ours: no element has a title, which macOS shows late and in its own look', () => {
    const found: string[] = [];
    for (const file of files) eachNode(file, (node, at) => {
      if (!ts.isJsxOpeningElement(node) && !ts.isJsxSelfClosingElement(node)) return;
      const tag = node.tagName.getText();
      if (!isElement(tag) || MAY_HAVE_A_TITLE.has(tag)) return;
      for (const attribute of node.attributes.properties) {
        const titled = ts.isJsxSpreadAttribute(attribute) ? literals(attribute.expression).some(object => has(object, 'title')) : attribute.name.getText() === 'title';
        if (titled) found.push(`${at()} <${tag}>`);
      }
    });
    expect(found).toEqual([]);
  });

  it('are the reason of a greyed menu entry too, and in the attributes a hook hands out: `tip`, not `title`', () => {
    const found: string[] = [];
    for (const file of files) eachNode(file, (node, at) => {
      if (!ts.isObjectLiteralExpression(node) || !((has(node, 'onSelect') && has(node, 'label')) || has(node, 'aria-label'))) return;
      if (literals(node).some(object => has(object, 'title'))) found.push(at());
    });
    expect(found).toEqual([]);
  });

  it('are drawn by one host: no stylesheet makes one from an attribute', () => {
    expect(styles.filter(file => /content:\s*attr\((?:data-tip|title|aria-label)/.test(readFileSync(file, 'utf8')))).toEqual([]);
  });
});

describe('buttons and menus', () => {
  const OLD = /(?:^|\s)(?:btn|iconbtn|icon-btn|ctx-menu|ctx-item|sheet-act-menu|sheet-act-item|sheet-tabs-act|tb-icon|cv-more-menu|cv-more-item|portal-menu)(?=\s|$)/;
  it('have no old copy left', () => {
    const found: string[] = [];
    for (const file of files) eachNode(file, (node, at) => {
      if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node)) && ts.findAncestor(node, up => ts.isJsxAttribute(up) && up.name.getText() === 'className') && OLD.test(node.text)) found.push(`${at()} ${node.text}`);
    });
    expect(found).toEqual([]);
  });

  it('icon buttons have a name: IconButton asks for one', () => {
    const found: string[] = [];
    for (const file of files) eachNode(file, (node, at) => {
      if (!ts.isJsxSelfClosingElement(node) || node.tagName.getText() !== 'IconButton') return;
      const names = node.attributes.properties.map(attribute => attribute.name?.getText());
      if (!names.includes('label')) found.push(at());
    });
    expect(found).toEqual([]);
  });

  it('a "…" button says that it opens a menu', () => {
    const found: string[] = [];
    for (const file of files) eachNode(file, (node, at) => {
      if (!ts.isJsxSelfClosingElement(node) || node.tagName.getText() !== 'IconButton') return;
      const { properties } = node.attributes;
      if (!properties.some(attribute => attribute.name?.getText() === 'icon' && /<(?:More|Ellipsis)/.test(attribute.getText()))) return;
      // `{...button}` is what useMenuButton hands out.
      if (!properties.some(attribute => ts.isJsxSpreadAttribute(attribute) || attribute.name.getText() === 'aria-haspopup')) found.push(at());
    });
    expect(found).toEqual([]);
  });

  it('only one component draws a menu', () => {
    // The emoji picker is a grid of its own until the composer's part.
    const own = new Set([join('src', 'ui', 'Menu.tsx'), join('src', 'im-composer', 'ImComposer.tsx')]);
    const found: string[] = [];
    for (const file of files) eachNode(file, (node, at) => {
      if (ts.isJsxAttribute(node) && node.name.getText() === 'role' && node.initializer && ts.isStringLiteral(node.initializer) && /^menuitem|^menu$/.test(node.initializer.text) && !own.has(file)) found.push(`${at()} ${node.initializer.text}`);
    });
    expect(found).toEqual([]);
  });
});
