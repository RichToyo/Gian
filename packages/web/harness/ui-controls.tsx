/**
 * v0.8.5: every kind of button in every state, and a menu with everything a
 * menu can have, over the app's page so that they stand in its theme:
 *   harness/app-conversations.html?controls=1&…
 * `data-state` names the state; the shots script forces it (`hover`, `active`,
 * `focus-visible`), the page itself shows the rest.
 */
import { createRoot } from 'react-dom/client';
import { Bell, Download, Plus, Reply, Scissors, Search, SendHorizontal, Settings, Square, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { LocaleProvider } from '../src/i18n/index.js';
import { Button, IconButton, Menu, tip, type ButtonVariant, type MenuEntry } from '../src/ui/index.js';

const STATES = ['rest', 'hover', 'active', 'focus-visible', 'greyed', 'busy'] as const;
const KINDS: Array<[ButtonVariant, string]> = [['primary', 'Create'], ['secondary', 'Cancel'], ['ghost', 'Details'], ['danger', 'Delete'], ['danger-soft', 'Remove']];
const nothing = () => {};
const MENU: MenuEntry[] = [
  { id: 'reply', label: 'Reply', icon: Reply, shortcut: 'im.reply', onSelect: nothing },
  { id: 'on', label: 'Show hidden files', checked: true, onSelect: nothing },
  { id: 'more', label: 'Copy', submenu: [{ id: 'later', label: 'Whole commit', hint: '40 letters', onSelect: nothing }, { id: 'tomorrow', label: 'Short commit', hint: '8 letters', onSelect: nothing }], onSelect: nothing },
  { id: 'grey', label: 'Attach screenshot', icon: Scissors, disabled: true, tip: 'Open a Session to attach page content', onSelect: nothing },
  { kind: 'separator', id: 'one' },
  { kind: 'header', id: 'places', label: 'Places' },
  { id: 'place', label: 'acme-web', detail: '~/Coding/acme-web', radio: true, checked: true, onSelect: nothing },
  { kind: 'separator', id: 'two' },
  { id: 'delete', label: 'Delete…', icon: Trash2, danger: true, onSelect: nothing },
];

function Board() {
  const [anchor, setAnchor] = useState<Element | null>(null);
  const state = (name: string) => ({ 'data-state': name, disabled: name === 'greyed', ...(name === 'greyed' && tip('Not without an Agent')), ...(name === 'busy' && { busy: true }) });
  return (
    <div data-testid="controls" style={{ position: 'fixed', zIndex: 900, inset: 0, margin: 'auto', width: 1500, height: 620, padding: 24, boxSizing: 'border-box', background: 'var(--surface)', color: 'var(--text)', borderRadius: 6, boxShadow: 'var(--shadow-3)', font: '400 13px var(--font-sans)' }}>
      <table style={{ borderSpacing: '18px 9px', margin: '-9px -18px' }}>
        <thead><tr>{['', ...STATES].map(name => <th key={name} style={{ textAlign: 'left', fontWeight: 400, color: 'var(--text-2)' }}>{name}</th>)}</tr></thead>
        <tbody>
          {(['lg', 'md', 'sm'] as const).flatMap(size => (size === 'md' ? KINDS : KINDS.slice(0, 2)).map(([variant, words]) => (
            <tr key={size + variant}><td style={{ color: 'var(--text-2)' }}>{variant} {size}</td>
              {STATES.map(name => <td key={name}><Button size={size} variant={variant} {...state(name)} icon={variant === 'primary' ? <Plus /> : undefined}>{words}</Button></td>)}</tr>
          )))}
          {(['bar', 'md', 'tool', 'sm'] as const).map(size => (
            <tr key={size}><td style={{ color: 'var(--text-2)' }}>icon {size}</td>
              {STATES.slice(0, 5).map(name => <td key={name}><IconButton size={size} icon={size === 'bar' ? <Bell /> : <Search />} label="Search" data-state={name} disabled={name === 'greyed'} /></td>)}
              <td>{size === 'md' && <div style={{ display: 'flex', gap: 8 }}><IconButton variant="primary" icon={<SendHorizontal />} label="Send" /><IconButton variant="danger" icon={<Square fill="currentColor" className="ui-stop" />} label="Stop" /></div>}</td></tr>
          ))}
        </tbody>
      </table>
      <div style={{ position: 'absolute', left: 930, top: 24, alignItems: 'center', display: 'flex', gap: 4 }}>
        <Button aria-haspopup="menu" aria-expanded={!!anchor} data-testid="controls-menu" onClick={event => { const at = event.currentTarget; setAnchor(open => (open ? null : at)); }}>Menu</Button>
        <IconButton icon={<Download />} label="Downloads" data-testid="tip-1" command="tab.reopen" />
        <IconButton icon={<Settings />} label="Settings" />
      </div>
      <Menu anchor={anchor} entries={MENU} onClose={() => setAnchor(null)} />
    </div>
  );
}

export function mountControls(): void {
  const at = document.body.appendChild(document.createElement('div'));
  createRoot(at).render(<LocaleProvider><Board /></LocaleProvider>);
}
