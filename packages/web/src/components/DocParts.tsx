import type { ComponentPropsWithoutRef } from 'react';
import type { ChangedEntry } from '../api.js';
import { useT } from '../i18n/index.js';
import { cx } from '../ui/cx.js';
import { Segmented, tip } from '../ui/index.js';

/** The row of tools under Panel 2's tabs (v0.8.5): what is open at the left,
 *  what it can do at the right. A page, a file, a diff and a commit have the
 *  same one. */
export function ToolRow({ className, ...rest }: ComponentPropsWithoutRef<'div'>) {
  return <div className={cx('tool-row', className)} {...rest} />;
}

/** A path as every row shows it: the name in full ink, its folder quiet. When
 *  the room is short the folder gives way first, from its start. */
export function FilePath({ path, from }: { path: string; from?: string | null }) {
  const at = path.lastIndexOf('/') + 1;
  return (
    <span className="file-path" {...tip(from ? `${from} → ${path}` : path)}>
      {from && <><span className="file-from">{from}</span><span className="file-arrow" aria-hidden>→</span></>}
      {at > 0 && <span className="file-dir"><bdi>{path.slice(0, at)}</bdi></span>}
      <span className="file-name">{path.slice(at)}</span>
    </span>
  );
}

/** How many lines came in and went out. */
export function LineCounts({ added, removed }: { added: number; removed: number }) {
  if (!added && !removed) return null;
  return (
    <span className="file-lines">
      {added > 0 && <span className="add">+{added}</span>}
      {removed > 0 && <span className="del">−{removed}</span>}
    </span>
  );
}

export type FileMarkKind = 'added' | 'modified' | 'deleted' | 'renamed' | 'copied' | 'type' | 'binary' | 'unknown';
const LETTER: Record<FileMarkKind, string> = { added: 'A', modified: 'M', deleted: 'D', renamed: 'R', copied: 'C', type: 'T', binary: 'B', unknown: '?' };

/** The same, for a file of the working tree. */
export const changeMark = (kind: ChangedEntry['kind']): FileMarkKind =>
  kind === 'create' ? 'added' : kind === 'delete' ? 'deleted' : kind === 'rename' ? 'renamed' : 'modified';

/** What happened to a file: one letter and its colour, never the colour alone. */
export function FileMark({ kind }: { kind: FileMarkKind }) {
  const t = useT();
  return <span className="file-mark" data-kind={kind} role="img" aria-label={t(`file.mark.${kind}`)}>{LETTER[kind]}</span>;
}

/** Source or Preview, for a file that has both. */
export function FileViewSwitch({ value, onChange, testIdPrefix }: { value: 'source' | 'preview'; onChange: (value: 'source' | 'preview') => void; testIdPrefix?: string }) {
  const t = useT();
  return (
    <Segmented size="sm" label={t('ide.file.view')} value={value} onValueChange={onChange} testIdPrefix={testIdPrefix}
               options={[{ value: 'source', label: t('ide.file.source') }, { value: 'preview', label: t('ide.file.preview') }]} />
  );
}
