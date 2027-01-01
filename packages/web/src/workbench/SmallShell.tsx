import { useEffect, useReducer, type ComponentProps, type CSSProperties, type ReactNode } from 'react';
import type { GianTerminal } from '@gian/shared';
import { Workbench } from '../components/shell/Workbench.js';
import { onTerminalDrawn } from '../components/terminal-wire.js';
import { TabInFrontContext } from './dirty-tabs.js';
import { fitWidths } from './fit.js';
import { PanelTwo } from './PanelTwo.js';
import { reportAgain, reportTabs } from './this-window.js';
import { windowWidth, type IdeLayoutController } from './use-ide-layout.js';

/**
 * The body of a small window (v0.8.8): the row of tabs, which is its title bar
 * too, and under it the tab in front with what belongs to it, and Panel 2. The
 * main window has the rest (IdeShell.tsx).
 */
export function SmallShell({ ide, workbench, rowEnd, rightPanel, onFocusWorkbench, onFocusRightPanel }: {
  ide: IdeLayoutController;
  workbench: Omit<ComponentProps<typeof Workbench>, 'state' | 'update' | 'onNewTab' | 'rowEnd'>;
  /** At the end of the row: what the app has to say about itself, and Panel 2's buttons. */
  rowEnd: ReactNode;
  rightPanel: ReactNode;
  onFocusWorkbench: () => void;
  onFocusRightPanel: () => void;
}) {
  const [, drawAgain] = useReducer((count: number) => count + 1, 0);
  useEffect(() => {
    window.addEventListener('resize', drawAgain);
    return () => window.removeEventListener('resize', drawAgain);
  }, []);
  const { layout: { right }, fit } = ide;
  const width = fitWidths(ide.wanted(), fit, false);
  const full = ide.panel2Full || (right.view !== null && fit.panel2 === 'over');
  return (
    <div className={`win${full ? ' p2-full' : right.view ? ' p2-beside' : ''}`} style={{ '--rp-w': `${width.panel2}px` } as CSSProperties} data-testid="ide-shell"
         onPointerDownCapture={onFocusWorkbench} onFocusCapture={onFocusWorkbench}>
      <TabInFrontContext.Provider value={!full}>
        <Workbench state={ide.layout.views.bots} update={ide.updateWorkbench} rowEnd={rowEnd} toasts={!full} {...workbench} />
      </TabInFrontContext.Provider>
      <PanelTwo ide={ide} width={width.panel2} max={width.panel2Max} half={() => Math.round(windowWidth() / 2)} onFocus={onFocusRightPanel}>
        {rightPanel}
      </PanelTwo>
    </div>
  );
}

/** Tells the desktop app which tabs this window has, its name (what is in front), and its terminals. */
export function WindowReport({ tabs, name, terminals }: { tabs: readonly string[]; name: string; terminals: () => GianTerminal[] }): null {
  const list = tabs.join('\n');
  const shells = terminals().map(({ id, name, session, front }) => [id, name, session, front].join('\t')).join('\n');
  useEffect(() => { reportTabs(list === '' ? [] : list.split('\n'), name, terminals); }, [list, name, shells, terminals]);
  // How they are drawn is told as the page goes (this-window.ts). One that crashes can't say it: so once they have kept a size for a moment, too.
  useEffect(() => {
    let timer = 0;
    const stop = onTerminalDrawn(() => { clearTimeout(timer); timer = window.setTimeout(reportAgain, 400); });
    return () => { stop(); clearTimeout(timer); };
  }, []);
  return null;
}
