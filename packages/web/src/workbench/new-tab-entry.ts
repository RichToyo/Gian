import { ExternalLink } from 'lucide-react';
import type { MenuEntry } from '../ui/index.js';
import { asNewTab } from './open-gesture.js';

/** "Open in new tab", the first entry of every row that opens something. */
export const newTabEntry = (t: (key: string) => string, open: () => void): MenuEntry =>
  ({ id: 'new-tab', label: t('rowMenu.newTab'), icon: ExternalLink, onSelect: () => asNewTab(open) });
