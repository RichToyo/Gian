/**
 * The page of a session, a bot or a Worker (v0.8.5), as an IM conversation has
 * it: the header, its tabs, and under them the conversation with the one right
 * pane beside it (RightPane.tsx).
 *
 * It also knows what waits for the owner on it. A request is a message with
 * buttons, and nothing is fixed over the composer: a pill there speaks of the
 * ones the owner does not have in front of them (conversations/questions.tsx).
 */
import { createContext, useContext, useEffect, useMemo, useRef, useState, type KeyboardEventHandler, type ReactNode } from 'react';
import { flashRow } from '../conversations/jump-flash.js';
import { NeedsPill, QuestionsContext, useQuestionsWatch, type QuestionsWatch } from '../conversations/questions.js';
import { TabInFrontContext } from '../workbench/dirty-tabs.js';
import { RightPane, useRightPaneForm, type RightPaneProps } from './RightPane.js';

export type PagePane = Omit<RightPaneProps, 'hostRef' | 'form'>;

/** What waits here and is not on the screen, and the way to the next one. */
export interface PageQuestions { hidden: number; go: () => void }
const PageQuestionsContext = createContext<PageQuestions>({ hidden: 0, go: () => undefined });
export const usePageQuestions = (): PageQuestions => useContext(PageQuestionsContext);

/** The buttons of the requests on the page, in the order they stand in. */
interface Asked { id: string; card: boolean }
const inOrder = (a: Element, b: Element) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1);

/** A question that just came is in front of the owner before anybody can say
 *  so: only what stays unseen for a moment gets a pill, and room for it. */
const LASTS_MS = 250;
function useLasting(n: number): number {
  const [lasting, setLasting] = useState(0);
  useEffect(() => {
    if (n <= lasting) { setLasting(n); return; }
    const timer = setTimeout(() => setLasting(n), LASTS_MS);
    return () => clearTimeout(timer);
  }, [n, lasting]);
  return Math.min(n, lasting);
}

export function ConversationPage({ head, tabs, pane, waiting = 0, onElsewhere, cardAsked = false, onCardAsked, className, testId, botId, onKeyDown, children }: {
  /** `inert`: the pane is over the whole page. */
  head?: (inert: boolean) => ReactNode;
  tabs?: (inert: boolean) => ReactNode;
  pane: PagePane | null;
  /** So many things wait here by what the Host says (waiting.ts). */
  waiting?: number;
  /** Shows the pane with the cards of those that stand in no message. */
  onElsewhere?: () => void;
  /** Somebody was led here for the next of those cards; `onCardAsked` takes it. */
  cardAsked?: boolean;
  onCardAsked?: () => void;
  className?: string;
  testId?: string;
  botId?: string;
  onKeyDown?: KeyboardEventHandler<HTMLDivElement>;
  children: ReactNode;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const form = useRightPaneForm(hostRef);
  const covered = pane !== null && form !== 'beside';
  const pageInFront = useContext(TabInFrontContext);
  const inert = covered && form === 'page';

  const { watch, seen } = useQuestionsWatch();
  const asked = useRef(new Map<HTMLElement, Asked>());
  const [known, setKnown] = useState<ReadonlySet<string>>(new Set());
  const watchAll = useMemo<QuestionsWatch>(() => {
    const say = () => setKnown(new Set([...asked.current.values()].map(item => item.id)));
    return {
      watch(id, buttons, card = false) {
        asked.current.set(buttons, { id, card });
        say();
        const stop = watch.watch(id, buttons, card);
        return () => { asked.current.delete(buttons); say(); stop(); };
      },
    };
  }, [watch]);
  const inFront = useMemo(() => new Set([
    ...(covered ? [] : seen.messages), ...seen.pane, ...[...seen.cards].filter(([, shown]) => shown).map(([id]) => id),
  ]), [covered, seen]);
  const hidden = useLasting(Math.max(waiting, known.size) - [...known].filter(id => inFront.has(id)).length);

  /** The next request not seen comes into view with the focus on it, and on
   *  none of its buttons: Enter answers nothing. */
  const [wanted, want] = useState<'message' | 'card' | null>(null);
  const closed = pane === null;
  useEffect(() => { if (cardAsked) { onCardAsked?.(); want('card'); } }, [cardAsked, onCardAsked]);
  // A card that comes late doesn't take the focus from what the owner does by then.
  useEffect(() => {
    if (!wanted) return;
    const stop = () => want(null);
    for (const name of ['pointerdown', 'keydown'] as const) window.addEventListener(name, stop, true);
    return () => { for (const name of ['pointerdown', 'keydown'] as const) window.removeEventListener(name, stop, true); };
  }, [wanted]);
  useEffect(() => {
    if (wanted === 'card' && closed) want(null);
    if (!wanted || (wanted === 'message' && covered) || (wanted === 'card' && closed)) return;
    const next = [...asked.current].filter(([, item]) => item.card === (wanted === 'card')).map(([buttons, { id }]) => ({ buttons, id }))
      .sort((a, b) => inOrder(a.buttons, b.buttons));
    const { buttons } = next.find(item => !inFront.has(item.id)) ?? next[0] ?? {};
    if (!buttons) return;
    want(null);
    const box = buttons.closest<HTMLElement>('[data-question-card], .cv-decision') ?? buttons;
    box.scrollIntoView({ block: wanted === 'card' ? 'nearest' : 'center' });
    box.tabIndex = -1;
    box.focus({ preventScroll: true });
    const row = box.closest<HTMLElement>('.cv-msg');
    if (row) flashRow(row);
  }, [wanted, covered, closed, inFront, known]);
  const latest = useRef({ covered, inFront, pane, onElsewhere });
  latest.current = { covered, inFront, pane, onElsewhere };
  const go = useRef(() => {
    const now = latest.current;
    if ([...asked.current.values()].some(item => !item.card && !now.inFront.has(item.id))) {
      if (now.covered) now.pane?.onClose();
      want('message');
    } else if (now.onElsewhere) {
      now.onElsewhere();
      want('card');
    }
  }).current;
  const questions = useMemo<PageQuestions>(() => ({ hidden, go }), [hidden, go]);

  return (
    <QuestionsContext.Provider value={watchAll}>
      <PageQuestionsContext.Provider value={questions}>
        <div className={`right-pane-page${className ? ` ${className}` : ''}`} data-testid={testId} data-bot-id={botId} data-pane={pane ? form : undefined} onKeyDown={onKeyDown}>
          {head?.(inert)}
          {tabs?.(inert)}
          <div className="right-pane-host" ref={hostRef}>
            <div className={`cv-col${covered ? ' right-pane-covered' : ''}`} inert={covered} data-covered={covered ? 'true' : undefined}>
              {/* Under its pane, nobody reads it. */}
              <TabInFrontContext.Provider value={pageInFront && !covered}>{children}</TabInFrontContext.Provider>
            </div>
            {pane && (
              <RightPane hostRef={hostRef} form={form} {...pane}>
                {pane.children}
                {covered && hidden > 0 && <div className="cv-pane-over"><div className="cv-pills"><NeedsPill n={hidden} onGo={go} /></div></div>}
              </RightPane>
            )}
          </div>
        </div>
      </PageQuestionsContext.Provider>
    </QuestionsContext.Provider>
  );
}
