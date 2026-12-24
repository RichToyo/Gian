/**
 * Share and Import for the custom theme (v0.8.4).
 *
 * Share copies the four slot colours as `#RRGGBB,#RRGGBB,#RRGGBB,#RRGGBB`
 * in slot order (navigation, selection, presence, notifications).
 *
 * Import accepts comma-separated hex colour strings: 4, 8 or 10 values,
 * `#` optional, whitespace around values tolerated, 3- or 6-digit hex,
 * any case. Four values map in slot order. Eight or ten values map
 * position 1 -> navigation, 3 -> selection, 7 -> presence and
 * 8 -> notifications; the other positions are ignored. Anything else is
 * rejected with a reason the dialog shows inline.
 */

import type { SlotColors } from './custom.js';

export function formatShare(colors: SlotColors): string {
  return colors.map(color => color.toUpperCase()).join(',');
}

export type ImportError =
  | { code: 'empty' }
  | { code: 'count'; count: number }
  | { code: 'value'; position: number; value: string };

export type ImportResult = { ok: true; colors: SlotColors } | { ok: false; error: ImportError };

const VALUE = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i;

/** 1-based positions read from an 8- or 10-value string, in slot order. */
export const LONG_FORM_POSITIONS = [1, 3, 7, 8] as const;

function normalize(digits: string): string {
  const six = digits.length === 3 ? digits.split('').map(d => d + d).join('') : digits;
  return `#${six.toUpperCase()}`;
}

export function parseImport(text: string): ImportResult {
  const trimmed = text.trim();
  if (trimmed === '') return { ok: false, error: { code: 'empty' } };
  const parts = trimmed.split(',').map(part => part.trim());
  if (parts.length !== 4 && parts.length !== 8 && parts.length !== 10) {
    return { ok: false, error: { code: 'count', count: parts.length } };
  }
  const values: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const match = VALUE.exec(parts[i]!);
    if (!match) return { ok: false, error: { code: 'value', position: i + 1, value: parts[i]!.slice(0, 24) } };
    values.push(normalize(match[1]!));
  }
  const picked = parts.length === 4 ? values : LONG_FORM_POSITIONS.map(position => values[position - 1]!);
  return { ok: true, colors: picked as unknown as SlotColors };
}
