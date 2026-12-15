import { useEffect, useRef } from 'react';
import { ArrowRight, Info, Plug } from 'lucide-react';
import { useT } from '../i18n/index.js';
import { closeWhereThingsMoved, useWhereThingsMovedOpen } from './where-things-moved.js';

/** Screen 0's "What moved where", in its order (Rev 4 board, Rev 5 top bar). */
const ROWS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] as const;

/**
 * The "Where things moved" sheet (0.8 M8, design-v1 screen 0): each 0.7.7
 * place and where it is in 0.8, plus the I3 note on agent-local MCP servers
 * (Milestones v1, M8 risk). Esc, the scrim and "Got it" close it.
 */
export function WhereThingsMovedSheet() {
  const open = useWhereThingsMovedOpen();
  const t = useT();
  const done = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    // Focus without scrolling, so the sheet opens at its title.
    done.current?.focus({ preventScroll: true });
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); closeWhereThingsMoved(); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);
  if (!open) return null;
  return (
    <div className="moved-scrim" data-testid="where-moved-scrim" onMouseDown={event => { if (event.target === event.currentTarget) closeWhereThingsMoved(); }}>
      <section className="moved-sheet" role="dialog" aria-modal="true" aria-labelledby="moved-title" data-testid="where-moved">
        <header className="moved-head">
          <h2 id="moved-title">{t('moved.title')}</h2>
          <span className="moved-ver">{t('moved.version')}</span>
        </header>
        <p className="moved-intro">{t('moved.intro')}</p>
        <div className="moved-cols" aria-hidden>
          <span>{t('moved.before')}</span>
          <span>{t('moved.after')}</span>
        </div>
        <ol className="moved-list">
          {ROWS.map(n => (
            <li key={n} className="moved-row" data-testid={`where-moved-row-${n}`}>
              <span className="moved-num" aria-hidden>{n}</span>
              <span className="moved-before">{t(`moved.row${n}.before`)}</span>
              <ArrowRight className="moved-arrow" aria-label={t('moved.to')} />
              <span className="moved-after">{t(`moved.row${n}.after`)}</span>
            </li>
          ))}
        </ol>
        <p className="moved-mcp" data-testid="where-moved-mcp">
          <Plug aria-hidden />
          <span><strong>{t('moved.mcp.title')}</strong> {t('moved.mcp.body')}</span>
        </p>
        <p className="moved-note"><Info aria-hidden /><span>{t('moved.note')}</span></p>
        <footer className="moved-foot">
          <span className="moved-again">{t('moved.again')}</span>
          <button ref={done} type="button" className="btn8 moved-done" data-testid="where-moved-done" onClick={closeWhereThingsMoved}>
            {t('moved.done')}
          </button>
        </footer>
      </section>
    </div>
  );
}
