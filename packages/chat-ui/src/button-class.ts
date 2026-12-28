/**
 * The look of a button in this package. It has no buttons of its own: each app
 * styles them, Gian Web by the classes of its one button (`ui-btn`, 36 high,
 * 28 with `sm`), Remote Web by `btn`.
 */
export type ButtonLook = 'primary' | 'secondary' | 'ghost' | 'danger-ghost';

export function buttonClass(look: ButtonLook, size?: 'sm'): string {
  const ui = look === 'danger-ghost' ? 'danger-soft' : look;
  return `btn ${look}${size ? ` ${size}` : ''} ui-btn ui-btn-${ui}${size ? ` ui-btn-${size}` : ''}`;
}
