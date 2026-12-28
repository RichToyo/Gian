/**
 * v0.8.5: every state as a dot, a word, a chip and a corner, and every count,
 * on each place it can stand, over the app's page so that they have its theme:
 *   harness/app-conversations.html?statuses=1&…
 */
import './clock.js';
import type { ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { LocaleProvider } from '../src/i18n/index.js';
import { Count, Presence, Status } from '../src/ui/index.js';
import { PRESENCE, STATUS, type PresenceState, type StatusState } from '../src/ui/states.js';

const STATES = Object.keys(STATUS) as StatusState[];
const TILE = <b style={{ width: 20, height: 20, borderRadius: 5, background: 'color-mix(in oklab, var(--accent) 25%, var(--surface))' }} />;

function Row({ state, children }: { state: StatusState; children?: ReactNode }) {
  return (
    <span style={{ display: 'grid', gridTemplateColumns: '26px 18px 134px 152px', alignItems: 'center', gap: 8, height: 30, padding: '0 8px' }}>
      {state in PRESENCE ? <Presence state={state as PresenceState}>{TILE}</Presence> : children ?? <i />}
      <Status state={state} as="dot" beside />
      <Status state={state} />
      <span><Status state={state} as="chip" /></span>
    </span>
  );
}
const Counts = () => (
  <span style={{ display: 'flex', alignItems: 'center', gap: 8, height: 34, padding: '0 8px' }}>
    <Count n={3} /><Count n={128} /><Count n={2} sign="@" /><Count n={3} kind="plain" /><Count n={2} kind="needs" /><Count n={2} kind="needs" small /><Count n={4} kind="bare" />
  </span>
);

const FRAME = { position: 'static', width: 'auto', height: 'auto', padding: 12, display: 'block', boxShadow: 'none', borderRadius: 0 } as const;

function Board() {
  const column = (title: string, node: ReactNode) => <div><p style={{ margin: '0 0 4px', font: '700 12px var(--font-sans)' }}>{title}</p>{node}</div>;
  return (
    <div data-testid="statuses" style={{ position: 'fixed', zIndex: 900, inset: 0, margin: 'auto', width: 1420, height: 660, display: 'flex', alignItems: 'stretch', color: 'var(--text)', font: '400 13px var(--font-sans)' }}>
      <div style={{ padding: 12, background: 'var(--surface)', borderRadius: '6px 0 0 6px' }}>{column('On a pane', <>{STATES.map(state => <Row key={state} state={state} />)}<Counts /></>)}</div>
      <div style={{ background: 'var(--sb-bg-solid)', backgroundImage: 'var(--wg-image)', backgroundSize: 'var(--wg-size, cover)' }}>
        <aside className="ide-sidebar" style={FRAME}>{column('In a sidebar', <>{STATES.map(state => <Row key={state} state={state} />)}<Counts /></>)}</aside>
      </div>
      <div style={{ background: 'var(--sb-bg-solid)', backgroundImage: 'var(--wg-image)', backgroundSize: 'var(--wg-size, cover)' }}>
        <aside className="ide-sidebar" style={FRAME}>
          {column('On a selected row', <>{STATES.map(state => <div key={state} className="side-row" aria-current="page" style={{ display: 'block', height: 30, padding: 0, borderRadius: 0, background: 'var(--sb-active)' }}><Row state={state} /></div>)}
            <div className="side-row" aria-current="page" style={{ display: 'block', height: 'auto', padding: 0, borderRadius: 0, background: 'var(--sb-active)' }}><Counts /></div></>)}
        </aside>
      </div>
      <div style={{ background: 'var(--sb-bg-solid)', backgroundImage: 'var(--wg-image)', backgroundSize: 'var(--wg-size, cover)', borderRadius: '0 6px 6px 0', flex: 1 }}>
        <nav className="ide-rail" style={{ ...FRAME, minWidth: 0 }}>
          {column('On the rail', <><span style={{ display: 'flex', alignItems: 'center', gap: 8, height: 30 }}><Presence state="idle">{TILE}</Presence>here</span>{(['unread', 'update', 'offline', 'running', 'failed', 'needs'] as const).map(state => <span key={state} style={{ display: 'flex', alignItems: 'center', gap: 8, height: 30 }}><Status state={state} as="dot" beside small />{state === 'running' || state === 'offline' ? <Presence state={state}>{TILE}</Presence> : <i style={{ width: 20 }} />}{state}</span>)}<Count n={2} /></>)}
        </nav>
      </div>
    </div>
  );
}

export function mountStatuses(): void {
  const at = document.body.appendChild(document.createElement('div'));
  createRoot(at).render(<LocaleProvider><Board /></LocaleProvider>);
}
