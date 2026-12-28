/** The chip in the text of a draft: a file, a folder, another conversation, a
 *  long paste. One node for the caret, one name for whoever reads it. */
import { ICON_SIZE_SMALL, ICON_STROKE } from '@gian/chat-ui';
import { $applyNodeReplacement, DecoratorNode, type LexicalNode, type LexicalUpdateJSON, type NodeKey, type SerializedLexicalNode, type Spread } from 'lexical';
import type { ComposerReferenceSegment } from '@gian/shared';

type SerializedReferenceNode = Spread<{
  referenceId: string;
  referenceType: ComposerReferenceSegment['referenceType'];
  label: string;
  kind?: 'file' | 'session';
}, SerializedLexicalNode>;

/** Lucide `file` / `message-square` as markup: the chips are built by a
 *  Lexical node outside React. Same size and absolute line as the icon rule. */
function chipGlyphSvg(paths: readonly string[]): string {
  const stroke = (ICON_STROKE * 24) / ICON_SIZE_SMALL;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="${ICON_SIZE_SMALL}" height="${ICON_SIZE_SMALL}" fill="none" stroke="currentColor" stroke-width="${stroke}" stroke-linecap="round" stroke-linejoin="round">${paths.map(d => `<path d="${d}"/>`).join('')}</svg>`;
}
const REFERENCE_FILE_GLYPH_SVG = chipGlyphSvg([
  'M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z',
  'M14 2v5a1 1 0 0 0 1 1h5',
]);
const REFERENCE_SESSION_GLYPH_SVG = chipGlyphSvg([
  'M22 17a2 2 0 0 1-2 2H6.828a2 2 0 0 0-1.414.586l-2.202 2.202A.71.71 0 0 1 2 21.286V5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2z',
]);

export class ReferenceNode extends DecoratorNode<null> {
  __referenceId: string;
  __referenceType: ComposerReferenceSegment['referenceType'];
  __label: string;
  __kind: 'file' | 'session' | undefined;

  static override getType(): string {
    return 'composer-reference';
  }

  static override clone(node: ReferenceNode): ReferenceNode {
    return new ReferenceNode(node.__referenceId, node.__referenceType, node.__label, node.__kind, node.__key);
  }

  static override importJSON(serialized: SerializedReferenceNode): ReferenceNode {
    return $createReferenceNode({
      id: serialized.referenceId,
      referenceType: serialized.referenceType,
      label: serialized.label,
      ...(serialized.kind === 'file' || serialized.kind === 'session' ? { kind: serialized.kind } : {}),
    }).updateFromJSON(serialized);
  }

  constructor(
    referenceId: string,
    referenceType: ComposerReferenceSegment['referenceType'],
    label: string,
    kind?: 'file' | 'session',
    key?: NodeKey,
  ) {
    super(key);
    this.__referenceId = referenceId;
    this.__referenceType = referenceType;
    this.__label = label;
    this.__kind = kind;
  }

  override afterCloneFrom(previous: this): void {
    super.afterCloneFrom(previous);
    this.__referenceId = previous.__referenceId;
    this.__referenceType = previous.__referenceType;
    this.__label = previous.__label;
    this.__kind = previous.__kind;
  }

  override updateFromJSON(serialized: LexicalUpdateJSON<SerializedReferenceNode>): this {
    return super.updateFromJSON(serialized);
  }

  override exportJSON(): SerializedReferenceNode {
    return {
      ...super.exportJSON(),
      type: 'composer-reference',
      version: 1,
      referenceId: this.__referenceId,
      referenceType: this.__referenceType,
      label: this.__label,
      ...(this.__kind ? { kind: this.__kind } : {}),
    };
  }

  override createDOM(): HTMLElement {
    const element = document.createElement('span');
    element.className = 'composer-inline-reference';
    element.dataset.referenceId = this.__referenceId;
    element.dataset.referenceType = this.__referenceType;
    if (this.__kind) element.dataset.referenceKind = this.__kind;
    element.setAttribute('role', 'button');
    element.setAttribute('aria-label', this.__label);
    element.setAttribute('contenteditable', 'false');
    const label = document.createElement('span');
    label.className = 'cir-label';
    label.textContent = this.__label;
    // Plain context chips get their '@' glyph from CSS ::before so the
    // editor's text content stays clean; attachments and file/session
    // references carry a real icon (their chip CSS suppresses the '@').
    if (this.__referenceType === 'attachment' || this.__kind === 'file' || this.__kind === 'session') {
      const glyph = document.createElement('span');
      glyph.className = 'cir-glyph';
      glyph.setAttribute('aria-hidden', 'true');
      glyph.innerHTML = this.__kind === 'session' ? REFERENCE_SESSION_GLYPH_SVG : REFERENCE_FILE_GLYPH_SVG;
      element.append(glyph, label);
    } else {
      element.append(label);
    }
    return element;
  }

  override updateDOM(previous: ReferenceNode, element: HTMLElement): boolean {
    if (previous.__kind !== this.__kind) return true;
    if (
      previous.__label !== this.__label
      || previous.__referenceId !== this.__referenceId
      || previous.__referenceType !== this.__referenceType
    ) {
      element.dataset.referenceId = this.__referenceId;
      element.dataset.referenceType = this.__referenceType;
      element.setAttribute('aria-label', this.__label);
      const labelEl = element.querySelector('.cir-label');
      if (labelEl) labelEl.textContent = this.__label;
      else element.textContent = this.__label;
    }
    return false;
  }

  override decorate(): null {
    return null;
  }

  override isInline(): true {
    return true;
  }

  override isKeyboardSelectable(): true {
    return true;
  }

  override getTextContent(): string {
    return `"${this.__label}"`;
  }

  reference(): ComposerReferenceSegment {
    const latest = this.getLatest();
    return {
      type: 'reference',
      id: latest.__referenceId,
      referenceType: latest.__referenceType,
      label: latest.__label,
      ...(latest.__kind ? { kind: latest.__kind } : {}),
    };
  }
}

export function $createReferenceNode(reference: Omit<ComposerReferenceSegment, 'type'>): ReferenceNode {
  return $applyNodeReplacement(new ReferenceNode(
    reference.id,
    reference.referenceType,
    reference.label,
    reference.kind,
  ));
}

export function $isReferenceNode(node: LexicalNode | null | undefined): node is ReferenceNode {
  return node instanceof ReferenceNode;
}
