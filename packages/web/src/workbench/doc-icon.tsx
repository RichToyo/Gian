import {
  File as FileIcon,
  FileCode,
  FileText,
  GitCommitHorizontal,
  GitCompare,
  Globe,
  ImageIcon,
  LayoutGrid,
  ListChecks,
  Settings,
  SquareTerminal,
} from 'lucide-react';
import type { SheetTab } from '../components/sheet-model.js';

/** The tab and path icon of a document tab, by its kind. */
export function DocIcon({ kind, size = 16 }: { kind: SheetTab['icoKind']; size?: number }) {
  const Glyph =
    kind === 'md' ? FileText
    : kind === 'ts' || kind === 'tsx' || kind === 'json' || kind === 'css' ? FileCode
    : kind === 'img' ? ImageIcon
    : kind === 'diff' ? GitCompare
    : kind === 'commit' ? GitCommitHorizontal
    : kind === 'plan' ? ListChecks
    : kind === 'grid' ? LayoutGrid
    : kind === 'gear' ? Settings
    : kind === 'term' ? SquareTerminal
    : kind === 'browser' ? Globe
    : FileIcon;
  return <Glyph size={size} aria-hidden />;
}
