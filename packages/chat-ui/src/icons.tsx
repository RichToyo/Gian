import type { ReactNode } from 'react';
import { LucideProvider } from 'lucide-react';

/**
 * One icon rule for every Gian surface (0.7.0, owner 2026-12-03), taken from
 * the design mockup: Lucide outline icons, 16px by default, drawn with the
 * same 1.5px line at any size (absolute stroke), round ends. Use 14px only in
 * dense meta rows and menus; never change the line width per icon.
 */
export const ICON_SIZE = 16;
export const ICON_SIZE_SMALL = 14;
export const ICON_STROKE = 1.5;

export function GianIconProvider({ children }: { children: ReactNode }) {
  return (
    <LucideProvider size={ICON_SIZE} strokeWidth={ICON_STROKE} absoluteStrokeWidth>
      {children}
    </LucideProvider>
  );
}
