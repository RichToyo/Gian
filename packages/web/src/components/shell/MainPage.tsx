import { useContext, type ReactNode } from 'react';
import { TabIdContext, TabInFrontContext } from '../../workbench/dirty-tabs.js';
import { useScrollMemory } from '../../workbench/scroll-memory.js';
import { PageSlotsContext, type PageSlots } from '../../workbench/page-slots.js';
import { isListPage, type PageKind } from '../../workbench/views.js';
import { ToastHost } from '../ToastHost.js';

/**
 * A page in the main pane that has no tab: Settings, Agents, Automations,
 * Connectors (workbench/views.ts). Like the page of a tab it comes back where
 * it was scrolled to, and it stays there, unseen, while something typed in it
 * isn't saved (workbench/dirty-tabs.ts). There is one of each, so its kind is
 * its name there.
 */
export function MainPage({ kind, place, slots, onScreen, toasts, children }: {
  kind: PageKind;
  /** What the scroll position belongs to: Settings has one for each section. */
  place: string;
  /** Where the list of a page of the rail goes. */
  slots: PageSlots;
  onScreen: boolean;
  toasts: boolean;
  children: ReactNode;
}) {
  const scroll = useScrollMemory(place);
  const inFront = useContext(TabInFrontContext);
  const content = (
    <TabIdContext.Provider value={kind}>
      <TabInFrontContext.Provider value={inFront && onScreen}>
        <PageSlotsContext.Provider value={isListPage(kind) ? slots : null}>{children}</PageSlotsContext.Provider>
      </TabInFrontContext.Provider>
    </TabIdContext.Provider>
  );
  const toast = onScreen && toasts && <ToastHost />;
  if (kind === 'settings') return <div ref={scroll} className="set8-host" data-testid="page-settings" hidden={!onScreen}>{content}{toast}</div>;
  return (
    <div className="wb-main" data-testid={`page-${kind}`} hidden={!onScreen}>
      <section className="pane focused">
        <div className="pane-card"><div ref={scroll} className="pane-body">{content}</div></div>
        {toast}
      </section>
    </div>
  );
}
