import { memo, useEffect, useRef, type ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';
import { useT } from '../i18n/index.js';
import { parseUnifiedDiff } from '../transcript/apply.js';
import { Alert, Button, EmptyLine } from '../ui/index.js';
import { FileMark, FilePath, LineCounts, type FileMarkKind } from './DocParts.js';

/** One row of a side-by-side hunk: each side is null when that side has no
 *  cell on this row (e.g. a pure add has no left cell). `n` is the 1-based
 *  line number in that file; `text` is the line body. */
type SplitCell = { n: number; text: string } | null;
/** `ctx` marks an unchanged context row (same text both sides) so the
 *  renderer can pick neutral styling instead of add/del coloring. */
type SplitRow = { left: SplitCell; right: SplitCell; ctx: boolean };
type DiffHunk = {
  header: string;
  lines: Array<{ kind: 'add' | 'del' | 'ctx'; text: string }>;
};

/** Turn a hunk's unified `lines` into aligned side-by-side rows.
 *  - ctx  → both sides, same text, both numbers advance.
 *  - del  → left only, old# advances.
 *  - add  → right only, new# advances.
 *  Consecutive del/add runs are paired row-by-row (del[i] with add[i]); any
 *  surplus del or add lines fall onto their own rows with the other side blank.
 *  Line numbers are seeded from the hunk header (` -old +new `). */
function splitHunkRows(header: string, lines: Array<{ kind: 'add' | 'del' | 'ctx'; text: string }>): SplitRow[] {
  const m = / -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? /.exec(header);
  let oldN = m ? Number(m[1]) : 1;
  let newN = m ? Number(m[2]) : 1;
  const rows: SplitRow[] = [];
  let i = 0;
  while (i < lines.length) {
    const ln = lines[i]!;
    if (ln.kind === 'ctx') {
      rows.push({ left: { n: oldN++, text: ln.text }, right: { n: newN++, text: ln.text }, ctx: true });
      i++;
      continue;
    }
    // Gather a contiguous run of del then add and pair them up by index.
    const dels: Array<{ n: number; text: string }> = [];
    const adds: Array<{ n: number; text: string }> = [];
    while (i < lines.length && lines[i]!.kind === 'del') dels.push({ n: oldN++, text: lines[i++]!.text });
    while (i < lines.length && lines[i]!.kind === 'add') adds.push({ n: newN++, text: lines[i++]!.text });
    const pairs = Math.max(dels.length, adds.length);
    for (let p = 0; p < pairs; p++) {
      rows.push({ left: dels[p] ?? null, right: adds[p] ?? null, ctx: false });
    }
  }
  return rows;
}

function SplitSide({
  side,
  cell,
  ctx,
}: {
  side: 'old' | 'new';
  cell: SplitCell;
  ctx: boolean;
}) {
  const change = side === 'old' ? 'del' : 'add';
  return (
    <div className={`sheet-diff-side ${side}${cell ? (ctx ? ' ctx' : ` ${change}`) : ' empty'}`}>
      <span className="num">{cell ? cell.n : ''}</span>
      <span className="txt">{cell ? cell.text : ''}</span>
    </div>
  );
}

/** No-wrap split view: one horizontal scroller per side for the whole file. */
function NoWrapSplitHunks({ hunks }: { hunks: DiffHunk[] }) {
  const prepared = hunks.map(hunk => ({
    header: hunk.header,
    rows: splitHunkRows(hunk.header, hunk.lines),
  }));
  return (
    <div className="sheet-diff-split-panes">
      {(['old', 'new'] as const).map(side => (
        <div className={`sheet-diff-pane ${side}`} key={side} data-side={side}>
          {prepared.map((hunk, hunkIndex) => (
            <div className="sheet-diff-hunk" key={hunkIndex}>
              <div className="sheet-diff-hunk-head">{hunk.header}</div>
              {hunk.rows.map((row, rowIndex) => (
                <SplitSide
                  key={rowIndex}
                  side={side}
                  cell={side === 'old' ? row.left : row.right}
                  ctx={row.ctx}
                />
              ))}
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

/**
 * A patch as lines with a colour for what came in and what went out, one under
 * the other or side by side (`split`). Without `wrap`, long lines scroll; side
 * by side each side has one scroller for the whole file.
 */
export const DiffBody = memo(function DiffBody({ diffText, path, split, wrap }: { diffText: string; path?: string; split?: boolean; wrap?: boolean }) {
  const t = useT();
  const files = parseUnifiedDiff(diffText);
  if (files.length === 0 || files.every(f => f.hunks.length === 0)) {
    return (
      <EmptyLine middle>
        {path ? `${t('sheet.noUncommittedChanges')} ${path}.` : t('sheet.noChanges')}
      </EmptyLine>
    );
  }
  const rootClass = `sheet-diff${split ? ' split' : ''}${wrap ? '' : ' nowrap'}`;
  return (
    <div className={rootClass}>
      {files.map((f, fi) => (
        <div key={fi} className="sheet-diff-file" data-path={f.path}>
          {files.length > 1 && (
            <div className="file-head"><FilePath path={f.path} /><LineCounts added={f.add} removed={f.del} /></div>
          )}
          {split && !wrap ? (
            <NoWrapSplitHunks hunks={f.hunks} />
          ) : f.hunks.map((h, hi) => (
              <div key={hi} className="sheet-diff-hunk">
                <div className="sheet-diff-hunk-head">{h.header}</div>
                {split
                  ? splitHunkRows(h.header, h.lines).map((row, ri) => (
                      <div key={ri} className="sheet-diff-row">
                        <SplitSide side="old" cell={row.left} ctx={row.ctx} />
                        <SplitSide side="new" cell={row.right} ctx={row.ctx} />
                      </div>
                    ))
                  : h.lines.map((ln, li) => (
                      <div key={li} className={`sheet-diff-ln ${ln.kind}`}>
                        <span className="sig">{ln.kind === 'add' ? '+' : ln.kind === 'del' ? '−' : ' '}</span>
                        <span className="txt">{ln.text}</span>
                      </div>
                    ))}
              </div>
            ))}
        </div>
      ))}
    </div>
  );
});

/** A file's patch as its owner has it: asked for once the file comes near. */
export interface FilePatch { status: 'idle' | 'loading' | 'loaded' | 'error'; diff: string | null; truncated?: boolean }

/**
 * One file of a diff or a commit: its row, which folds it and stays in view
 * while its lines scroll, and under it the lines, or why there are none.
 */
export function DiffFile({ path, from, kind, added, removed, binary = false, patch, collapsed, split, wrap, onToggle, onLoad }: {
  path: string;
  from?: string | null;
  kind: FileMarkKind;
  added: number;
  removed: number;
  /** Nothing to show line by line, and nothing to ask for. */
  binary?: boolean;
  patch: FilePatch;
  collapsed: boolean;
  split: boolean;
  wrap: boolean;
  onToggle: () => void;
  /** Ask for the patch: when it comes near, and again after a failure. */
  onLoad: () => void;
}) {
  const t = useT();
  const nearRef = useRef<HTMLDivElement>(null);
  const loadRef = useRef(onLoad);
  loadRef.current = onLoad;
  const waiting = !collapsed && !binary && patch.status === 'idle';
  useEffect(() => {
    if (!waiting) return;
    const element = nearRef.current;
    if (!element || typeof IntersectionObserver === 'undefined') {
      loadRef.current();
      return;
    }
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return;
      observer.disconnect();
      loadRef.current();
    }, { rootMargin: '240px' });
    observer.observe(element);
    return () => observer.disconnect();
  }, [waiting, path]);

  let body: ReactNode = null;
  if (collapsed) body = null;
  else if (binary) body = <Alert small>{t('history.file.binary')}</Alert>;
  else if (patch.status === 'error') {
    body = <Alert small tone="danger" action={<Button size="sm" onClick={onLoad}>{t('common.retry')}</Button>}>{t('history.file.failed')}</Alert>;
  } else if (patch.status !== 'loaded') {
    body = (
      <div className="sk" ref={nearRef} role="status" aria-label={t('history.file.loading')}>
        {[34, 88, 72, 81].map(width => <span key={width} className="sk-line" style={{ width: `${width}%` }} />)}
      </div>
    );
  } else {
    body = (
      <>
        {patch.truncated && <Alert small tone="warning">{t('history.file.truncated')}</Alert>}
        {patch.diff !== null && <DiffBody diffText={patch.diff} path={path} split={split} wrap={wrap} />}
      </>
    );
  }
  return (
    <div className={`cs-file${collapsed ? ' collapsed' : ''}`} data-path={path}>
      <button type="button" className="file-head" aria-expanded={!collapsed} onClick={onToggle}>
        <ChevronDown className="caret" aria-hidden />
        <FileMark kind={kind} />
        <FilePath path={path} from={from} />
        {binary ? <span className="file-lines">{t('history.file.binaryTag')}</span> : <LineCounts added={added} removed={removed} />}
      </button>
      {body}
    </div>
  );
}
