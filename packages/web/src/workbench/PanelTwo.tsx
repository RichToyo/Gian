import { useEffect, useRef, type ReactNode } from 'react';
import { Maximize2, Minimize2, PanelRightClose } from 'lucide-react';
import { ToastHost } from '../components/ToastHost.js';
import { useT } from '../i18n/index.js';
import { IconButton } from '../ui/index.js';
import { ofInputMethod } from '../ui/LiveInput.js';
import { MAGNET } from './detents.js';
import { RIGHT_PANEL_WIDTH, panel2Stops } from './fit.js';
import type { IdeLayoutController, RightPanelView } from './use-ide-layout.js';
import { useSash } from './use-sash.js';

/**
 * Panel 2's box, with the edge that is dragged and its two buttons: beside the
 * main pane, or in its place. That is so in fullscreen (Q23), as the button
 * there says, or because the window has room for only one of them (fit.ts).
 * Escape brings the main pane back, and so does whatever opens in it.
 */
export function PanelTwo({ ide, width, max, half, sidebarOver, onFocus, children }: {
  ide: IdeLayoutController;
  width: number;
  max: number;
  /** As wide as the main pane. */
  half: () => number;
  /** Puts away the sidebar that lies over it: Escape does that first. */
  sidebarOver?: (() => void) | undefined;
  onFocus?: (() => void) | undefined;
  /** Always mounted (terminals keep running); shown while a mode is open. */
  children: ReactNode;
}) {
  const t = useT();
  const { layout: { right }, panel2Full, setPanel2Full, setRightView } = ide;
  const panel = useRef<HTMLElement>(null);
  const alone = right.view !== null && ide.fit.panel2 === 'over', full = panel2Full || alone;
  // The mode it had, for a drag that closes it and comes back.
  const last = useRef<RightPanelView>('preview');
  if (right.view) last.current = right.view;
  const sash = useSash({
    label: t('pane.resize.label'),
    width,
    min: RIGHT_PANEL_WIDTH.min,
    max,
    initial: RIGHT_PANEL_WIDTH.initial,
    open: true,
    detents: () => panel2Stops(half()),
    magnet: MAGNET,
    grows: 'left',
    onWidth: ide.setRightWidth,
    onOpen: open => setRightView(open ? last.current : null),
    onDrag: ide.setResizing,
    draw: px => { if (panel.current) panel.current.style.width = px === null ? '' : `${px}px`; },
  });
  const escape = useRef(() => {});
  escape.current = sidebarOver ?? (() => { if (alone) setRightView(null); else setPanel2Full(false); });
  useEffect(() => {
    if (!full) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape' && !event.defaultPrevented && !ofInputMethod(event)) escape.current(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [full]);
  return (
    <section
      ref={panel}
      className="rpanel"
      hidden={!right.view}
      inert={!!sidebarOver && full}
      data-mode={right.view ?? undefined}
      data-testid="right-panel"
      onPointerDownCapture={() => { if (sidebarOver) ide.setSidebarOpen(false); onFocus?.(); }}
      onFocusCapture={() => onFocus?.()}
    >
      <div {...sash} className={`rp-sash${sash.className}`} data-testid="panel2-resize" />
      <div className="pane-card" data-tools={alone ? 'one' : undefined}>
        {children}
        {/* Panel 2's own Expand / Collapse (mock 8, Q23): top right of every mode. */}
        <div className="rp8-tools" data-testid="panel2-tools">
          {!alone && (
            <IconButton icon={full ? <Minimize2 /> : <Maximize2 />} label={t(full ? 'panels8.restore' : 'panels8.fullscreen')}
              data-testid="panel2-fullscreen"
              aria-pressed={full}
              onClick={() => setPanel2Full(!full)} />
          )}
          <IconButton icon={<PanelRightClose />} label={t(alone ? 'panels8.back' : 'panels8.collapse')}
            data-testid="panel2-collapse"
            onClick={() => setRightView(null)} />
        </div>
      </div>
      {/* Panel 1 is hidden then: Panel 2 is the pane that shows toasts. */}
      {full && <ToastHost />}
    </section>
  );
}
