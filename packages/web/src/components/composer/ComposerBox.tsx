/**
 * The box you write in, the same in a conversation, a thread, a card on the
 * page Threads, an edit, a session, a side chat and New Session (v0.8.5):
 * one line around the text, its files and one row of tools. It grows with the
 * text up to half of its pane, then the text scrolls. Files can be dropped
 * anywhere on the pane. What it holds is up to each place.
 */
import { useLayoutEffect, useRef, useState, type CSSProperties, type FormEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useT } from '../../i18n/index.js';
import { cx } from '../../ui/cx.js';
import { pageZoom } from '../../ui/place.js';
import { draggedFile } from '../../workbench/open-gesture.js';
import type { DroppedFile } from './local-things.js';
import './composer.css';

/** The column a composer stands in: half of it is the most it takes, and all of it takes files. */
const paneOf = (box: HTMLElement): HTMLElement | null => box.closest<HTMLElement>('[data-composer-pane], .right-pane, .cv-col');

const carriesFiles = (event: DragEvent): boolean => event.dataTransfer?.types?.includes('Files') ?? false;

function droppedFiles(transfer: DataTransfer | null): DroppedFile[] {
  // Items mostly know a folder from a file; the list of files is the fallback.
  const known = Array.from(transfer?.items ?? []).filter(item => item.kind === 'file').flatMap(item => {
    const file = item.getAsFile();
    const entry = (item as DataTransferItem & { webkitGetAsEntry?: () => { isDirectory: boolean } | null }).webkitGetAsEntry?.() ?? null;
    return file ? [{ file, folder: entry?.isDirectory === true }] : [];
  });
  return known.length ? known : Array.from(transfer?.files ?? []).map(file => ({ file, folder: false }));
}

export interface ComposerBoxProps {
  className?: string | undefined;
  style?: CSSProperties;
  testId?: string | undefined;
  mode?: string | undefined;
  onSubmit: () => void;
  /** Files dropped on the pane; without it the box takes none. */
  onFiles?: ((files: DroppedFile[]) => void) | null | undefined;
  /** The row of a file dropped there, from the session's own Files. */
  onFileRow?: ((path: string) => void) | null | undefined;
  /** There is something in the box: the hint under it shows while you type. */
  typing?: boolean;
  hint?: string | null;
  children: ReactNode;
}

export function ComposerBox({ className, style, testId, mode, onSubmit, onFiles = null, onFileRow = null, typing = false, hint, children }: ComposerBoxProps) {
  const t = useT();
  const box = useRef<HTMLFormElement>(null);
  const [over, setOver] = useState<DOMRect | null>(null);

  useLayoutEffect(() => {
    const element = box.current;
    if (!element) return;
    const pane = paneOf(element);
    const fit = () => {
      const height = pane?.clientHeight || window.innerHeight / pageZoom();
      element.style.setProperty('--composer-most', `${Math.floor(height / 2)}px`);
    };
    fit();
    if (!pane || typeof ResizeObserver !== 'function') {
      window.addEventListener('resize', fit);
      return () => window.removeEventListener('resize', fit);
    }
    const observer = new ResizeObserver(fit);
    observer.observe(pane);
    return () => observer.disconnect();
  }, []);

  const take = useRef({ onFiles, onFileRow });
  take.current = { onFiles, onFileRow };
  const takes = Boolean(onFiles);
  useLayoutEffect(() => {
    const element = box.current;
    if (!element || !takes) return;
    const pane = paneOf(element) ?? element;
    // A drag that comes over the pane stays over it from one child to the next.
    let gone: ReturnType<typeof setTimeout> | undefined;
    const onOver = (event: DragEvent) => {
      const row = !carriesFiles(event) && take.current.onFileRow !== null && draggedFile() !== null;
      if (!row && !carriesFiles(event)) return;
      event.preventDefault();
      if (row && event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
      clearTimeout(gone);
      setOver(rect => rect ?? pane.getBoundingClientRect());
    };
    const onLeave = (event: DragEvent) => {
      if (event.relatedTarget instanceof Node && pane.contains(event.relatedTarget)) return;
      clearTimeout(gone);
      gone = setTimeout(() => setOver(null), 60);
    };
    const onDrop = (event: DragEvent) => {
      clearTimeout(gone);
      setOver(null);
      const files = droppedFiles(event.dataTransfer);
      const row = files.length === 0 ? draggedFile() : null;
      if (files.length === 0 && (row === null || !take.current.onFileRow)) return;
      event.preventDefault();
      if (row !== null) take.current.onFileRow?.(row); else take.current.onFiles?.(files);
    };
    pane.addEventListener('dragover', onOver);
    pane.addEventListener('dragleave', onLeave);
    pane.addEventListener('drop', onDrop);
    return () => {
      clearTimeout(gone);
      setOver(null);
      pane.removeEventListener('dragover', onOver);
      pane.removeEventListener('dragleave', onLeave);
      pane.removeEventListener('drop', onDrop);
    };
  }, [takes]);

  const zoom = over ? pageZoom() : 1;
  return (
    <form ref={box} className={cx('composer', className)} style={style} data-testid={testId} data-mode={mode} data-typing={typing || undefined} data-dragging={over ? 'true' : undefined}
          onSubmit={(event: FormEvent) => { event.preventDefault(); onSubmit(); }}>
      {children}
      {hint && <p className="composer-hint" aria-hidden>{hint}</p>}
      {over && createPortal(
        <div className="composer-drop" aria-hidden style={{ left: over.left / zoom, top: over.top / zoom, width: over.width / zoom, height: over.height / zoom }}>{t('imComposer.drop')}</div>,
        document.body,
      )}
    </form>
  );
}
