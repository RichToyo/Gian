/**
 * An input method as the engines report it, for tests of fields that work while
 * somebody types. The orders are the engines' own:
 * - Chromium: a key of code 229, the marked text, `input`; at the end
 *   `compositionend` comes last.
 * - Safari: at the end the marked text goes and the word comes, both as
 *   `input`, then `compositionend`, and only then the key that ended it, with
 *   code 229 and without `isComposing`.
 * - Firefox: `compositionend`, then one more `input`.
 * Another input source chosen in the middle of a word takes the marked text as
 * it is, without a key.
 */
import { fireEvent } from '@testing-library/react';

export type Engine = 'chromium' | 'safari' | 'firefox';
export const ENGINES: readonly Engine[] = ['chromium', 'safari', 'firefox'];

/** The word for "hello" in Chinese and in Japanese, and "Hangul" in Korean, with what stands in the field on the way. */
export const WORDS = {
  chinese: { steps: ['n', 'ni', 'ni h', 'ni hao'], word: String.fromCodePoint(0x4f60, 0x597d) },
  japanese: { steps: ['n', 'ni', 'nihon'].map((step, at) => (at === 0 ? step : String.fromCodePoint(...(at === 1 ? [0x306b] : [0x306b, 0x307b, 0x3093])))), word: String.fromCodePoint(0x65e5, 0x672c) },
  korean: { steps: [[0x3147], [0x314e, 0x314f], [0xd55c]].map(step => String.fromCodePoint(...step)), word: String.fromCodePoint(0xd55c) },
} as const;

/** Text the engine put there itself, which React has not heard of yet. */
const put = (field: HTMLInputElement, value: string) => Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value);
const show = (field: HTMLInputElement, value: string) => fireEvent.input(field, { target: { value }, isComposing: true });
/** A key while the input method writes: it is the input method's. */
export const imeKey = (field: HTMLInputElement, key: string) => fireEvent.keyDown(field, { key, keyCode: 229, isComposing: true });

/** Marked text after what stands in the field. Gives back what stood there. */
export function compose(field: HTMLInputElement, steps: readonly string[]): string {
  const before = field.value;
  steps.forEach((step, at) => {
    fireEvent.keyDown(field, { key: step.at(-1), keyCode: 229, isComposing: at > 0 });
    if (at === 0) fireEvent.compositionStart(field, { data: '' });
    fireEvent.compositionUpdate(field, { data: step });
    show(field, before + step);
  });
  return before;
}

/** `by`: the key that takes or drops the word, or null for another input source. */
export function finish(field: HTMLInputElement, value: string, by: string | null, engine: Engine = 'chromium'): void {
  if (by && engine !== 'safari') imeKey(field, by);
  if (engine === 'safari') show(field, '');
  if (engine === 'firefox') put(field, value); else show(field, value);
  fireEvent.compositionEnd(field, { data: value });
  if (engine === 'firefox') fireEvent.input(field, { isComposing: false });
  if (by && engine === 'safari') fireEvent.keyDown(field, { key: by, keyCode: 229, isComposing: false });
  if (by) fireEvent.keyUp(field, { key: by, keyCode: by === 'Enter' ? 13 : 27 });
}
