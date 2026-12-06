/**
 * The small icon set Remote Web needs, drawn with Lucide under the shared
 * Gian icon rule (0.7.0, owner 2026-12-03): 16px by default, 14px for dense
 * rows and menus, the same 1.5px line everywhere (GianIconProvider).
 */

import {
  Check, ChevronDown, ChevronLeft, ChevronRight, Clock, Download, FileIcon, Menu, Monitor,
  PanelLeft, Paperclip, Pencil, Plus, RefreshCw, Search, Send, Settings, Square, SquarePen,
  TriangleAlert, WifiOff, X,
  type LucideIcon,
} from 'lucide-react';
import { ICON_SIZE, ICON_SIZE_SMALL } from '@gian/chat-ui';

const ICONS = {
  menu: Menu,
  back: ChevronLeft,
  forward: ChevronRight,
  plus: Plus,
  settings: Settings,
  close: X,
  download: Download,
  'caret-down': ChevronDown,
  'caret-right': ChevronRight,
  warning: TriangleAlert,
  'wifi-off': WifiOff,
  refresh: RefreshCw,
  send: Send,
  stop: Square,
  edit: Pencil,
  clock: Clock,
  file: FileIcon,
  sidebar: PanelLeft,
  check: Check,
  search: Search,
  compose: SquarePen,
  paperclip: Paperclip,
  computer: Monitor,
} satisfies Record<string, LucideIcon>;

interface IconProps {
  name: keyof typeof ICONS;
  size?: number;
}

/** Snap a call site's size onto the two-step scale: up to 14 → 14, 15–16 →
 *  16. Larger sizes are illustrative (empty states) and pass through. */
function ruleSize(size: number | undefined): number {
  if (size === undefined) return ICON_SIZE;
  if (size > ICON_SIZE) return size;
  return size <= ICON_SIZE_SMALL ? ICON_SIZE_SMALL : ICON_SIZE;
}

export function Icon({ name, size }: IconProps) {
  const Glyph = ICONS[name];
  // Stop is the one solid glyph (a filled square), as before.
  return name === 'stop'
    ? <Glyph size={ruleSize(size)} fill="currentColor" aria-hidden />
    : <Glyph size={ruleSize(size)} aria-hidden />;
}
