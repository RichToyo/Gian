/**
 * 0.8.2 WS-2 primitives gallery: every shared UI primitive (src/ui/**) on
 * one page, for acceptance against docs/releases/0.8.2/design/system/
 * visual-language.md and skins/preview.html. Opened from the app harness:
 *   harness/app-conversations.html?gallery=1&theme=warm|light|dark
 * Optional `&accent=<preset>` (default: the page's, plum) and `&dialog=1`
 * (opens the modal Dialog over the gallery). Nothing leaves the browser.
 */
import './clock.js';
import { StrictMode, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  Bell, Bot, Check, Inbox, MessageSquare, Plug, Plus, Search, Settings, Sparkles, Trash2, TriangleAlert, Undo2, Zap,
} from 'lucide-react';
import { LocaleProvider } from '../src/i18n/index.js';
import {
  Button, Chip, Count, Dialog, DialogPanel, EmptyState, FilterChip, ContentHead, IconButton, ListPage,
  OpenRow, Page, PageBody, PageHeader, Row, Section, Segmented, Select, SideRow, SideSection, Status, Switch, ToastCard, useListPage,
} from '../src/ui/index.js';
import { SKIN_CATALOG } from '@gian/shared';
import '../src/styles/index.css';

const TYPE_ROLES = [
  ['Dialog', '--fs-dialog', '--fw-black', '--lh-dialog', '22 / 1.25 / 900'],
  ['Head', '--fs-head', '--fw-black', '--lh-head', '18 / 1.33 / 900'],
  ['Text', '--fs-text', '--fw-regular', '--lh-text', '15 / 1.5 / 400'],
  ['Small', '--fs-small', '--fw-regular', '--lh-small-text', '13 / 1.25 / 400'],
  ['Meta', '--fs-meta', '--fw-regular', '--lh-meta', '12 / 1.5 / 400'],
  ['Label', '--fs-label', '--fw-bold', '--lh-label', '11 / 12 / 700'],
] as const;
const RADII = ['--r-xs', '--r-sm', '--r-md', '--r-lg', '--r-pill'] as const;
const SURFACES = [
  ['bg', '--bg'], ['surface', '--surface'], ['raised', '--surface-raised'], ['inset', '--surface-inset'],
  ['overlay', '--surface-overlay'], ['fill subtle', '--surface-2'], ['fill strong', '--surface-3'],
] as const;

function Swatch({ name, cssVar }: { name: string; cssVar: string }) {
  return (
    <div className="gal-swatch">
      <span style={{ background: `var(${cssVar})` }} />
      <small>{name}<code>{cssVar}</code></small>
    </div>
  );
}

function Gallery() {
  const [notify, setNotify] = useState(true);
  const [sounds, setSounds] = useState(false);
  const [mode, setMode] = useState<'system' | 'light' | 'dark'>('system');
  const [tab, setTab] = useState<'overview' | 'launch' | 'usage'>('overview');
  const [filters, setFilters] = useState({ running: true, unread: false, needs: false });
  const [selected, setSelected] = useState('claude');
  const [open, setOpen] = useState(true);
  const listFrame = useListPage(false, () => undefined);
  const [dialogOpen, setDialogOpen] = useState(new URLSearchParams(window.location.search).get('dialog') === '1');
  const skin = document.body.getAttribute('data-skin');

  return (
    <div className="gal" data-testid="ui-gallery">
      <div className="gal-island">
        <Page>
          <PageHeader
            title="Primitives"
            description={`The 0.8.2 shared controls in this theme (skin: ${skin ?? 'none'}).`}
            actions={<><Button variant="secondary">Export</Button><Button variant="primary" icon={<Plus />}>New bot</Button></>}
          />

          <Section title="Grouped rows">
              <Row
                label="Desktop notifications"
                help="Show a banner when a bot needs you."
                labelId="gal-notify"
                control={<Switch checked={notify} onCheckedChange={setNotify} aria-labelledby="gal-notify" />}
              />
              <Row
                label="Sounds"
                help="Off by default."
                labelId="gal-sounds"
                control={<Switch checked={sounds} onCheckedChange={setSounds} aria-labelledby="gal-sounds" />}
              />
              <Row
                label="Appearance"
                help="Light, Dark or follow the system."
                control={(
                  <Segmented
                    label="Appearance"
                    value={mode}
                    onValueChange={setMode}
                    options={[{ value: 'system', label: 'System' }, { value: 'light', label: 'Light' }, { value: 'dark', label: 'Dark' }]}
                  />
                )}
              />
              <Row
                label="Open at launch"
                htmlFor="gal-launch"
                control={(
                  <Select id="gal-launch" defaultValue="last" options={[
                    { value: 'im', label: 'IM' }, { value: 'bots', label: 'Bots & Sessions' }, { value: 'last', label: 'Last view' },
                  ]} />
                )}
              />
              <Row label="Disabled switch" help="Uses --text-disabled, not opacity." control={<Switch checked label="Disabled switch" disabled />} />
          </Section>

          <Section title="Buttons" aside="36 / 28 px">
              <div className="gal-wrap">
                <Button variant="primary">Primary</Button>
                <Button variant="secondary">Secondary</Button>
                <Button variant="ghost">Ghost</Button>
                <Button variant="danger" icon={<Trash2 />}>Delete</Button>
                <Button variant="danger-soft">Remove</Button>
                <Button variant="primary" disabled>Disabled</Button>
              </div>
              <div className="gal-wrap">
                <Button size="sm" variant="primary">Small primary</Button>
                <Button size="sm" variant="secondary" icon={<Settings />}>Small secondary</Button>
                <Button size="sm" variant="ghost">Small ghost</Button>
                <IconButton label="Search" icon={<Search />} />
                <IconButton label="Notifications" icon={<Bell />} />
                <IconButton label="Settings" size="sm" icon={<Settings />} />
              </div>
          </Section>

          <Section title="Segmented, chips, badges and status">
              <div className="gal-wrap">
                <Segmented
                  role="tablist"
                  label="Agent detail"
                  value={tab}
                  onValueChange={setTab}
                  options={[{ value: 'overview', label: 'Overview' }, { value: 'launch', label: 'Launch' }, { value: 'usage', label: 'Usage' }]}
                />
                <Segmented
                  size="sm"
                  label="Density"
                  value="cozy"
                  onValueChange={() => {}}
                  options={[{ value: 'compact', label: 'Compact' }, { value: 'cozy', label: 'Cozy' }, { value: 'roomy', label: 'Roomy', disabled: true }]}
                />
              </div>
              <div className="gal-wrap">
                <Chip tone="neutral">Local bot</Chip>
                <Chip tone="accent">Default</Chip>
                {(['running', 'needs', 'failed', 'done', 'paused'] as const).map(state => <Status key={state} state={state} as="chip" />)}
              </div>
              <div className="gal-wrap">
                <FilterChip pressed={filters.running} onPressedChange={running => setFilters(f => ({ ...f, running }))} count={3}>Running</FilterChip>
                <FilterChip pressed={filters.unread} onPressedChange={unread => setFilters(f => ({ ...f, unread }))} count={12}>Unread</FilterChip>
                <FilterChip pressed={filters.needs} onPressedChange={needs => setFilters(f => ({ ...f, needs }))}>Needs you</FilterChip>
                <Count n={3} />
                <Count n={128} />
                <span className="gal-dots">
                  {(['running', 'needs', 'failed', 'done', 'offline', 'busy'] as const).map(state => <Status key={state} state={state} as="dot" />)}
                  <Status state="ready" as="dot" small />
                </span>
              </div>
          </Section>

          <Section title="Rows that open" aside="one line each">
            <OpenRow label="Get the release ready" help="1/3 workers · 1 running · 4m" end={<Status as="dot" state="running" />} open={open} onOpen={() => setOpen(now => !now)}
                     control={<Button size="sm" variant="ghost">Cancel</Button>}>
              <OpenRow label="Fix the relay test" help="Codex · high · 2m" end={<Status state="needs" />} onOpen={() => undefined} current />
              <OpenRow label="Write the notes" help="Codex · 1m" end={<Status as="dot" state="done" />} onOpen={() => undefined} />
            </OpenRow>
            <OpenRow label="Bump the lockfile" help="0 workers · 1m" end={<Status as="dot" state="running" />} open={false} onOpen={() => undefined} />
          </Section>
        </Page>
      </div>

      <div className="gal-island gal-ld" data-testid="ui-gallery-list-detail">
        <ListPage
          frame={listFrame} title="Agents" listLabel="Agents" add={{ name: 'Add Agent', testId: 'gal-add', onClick: () => undefined }}
          list={(
            <SideSection id="gal" label="Your agents" icon={<Bot />}>
              {[
                { id: 'claude', title: 'Claude Code', state: 'ready' as const, icon: <Sparkles /> },
                { id: 'codex', title: 'Codex (work)', state: 'setup' as const, icon: <Zap /> },
                { id: 'agy', title: 'Antigravity', state: 'off' as const, icon: <Bot /> },
              ].map(item => (
                <SideRow key={item.id} icon={item.icon} name={item.title} current={selected === item.id} end={<Status as="dot" state={item.state} />} onClick={() => setSelected(item.id)} />
              ))}
            </SideSection>
          )}
        >
          <div className="page-entry">
            <ContentHead back={listFrame.back} mark={<Sparkles />} title="Claude Code"><Status as="chip" state="ready" /></ContentHead>
            <PageBody label="Claude Code">
              <Section title="Defaults">
                <Row label="Model" control={<Select size="sm" defaultValue="opus" options={[{ value: 'opus', label: 'Opus' }, { value: 'sonnet', label: 'Sonnet' }]} />} />
                <Row label="Thinking" control={<Select size="sm" defaultValue="high" options={[{ value: 'high', label: 'High' }, { value: 'low', label: 'Low' }]} />} />
              </Section>
              <Section title="Command"><pre className="ui-code">claude --model opus --permission-mode default</pre></Section>
            </PageBody>
          </div>
        </ListPage>
      </div>

      <div className="gal-island gal-grid2">
        <div>
          <EmptyState kind="empty" icon={<Bot />} title="No bots yet" description="Create a bot to give an Agent a name, a channel and its own workspace." action={<Button variant="primary" icon={<Plus />}>New bot</Button>} />
        </div>
        <div>
          <EmptyState kind="cleared" icon={<Inbox />} title="All caught up" description="Nothing needs you right now." />
        </div>
        <div>
          <EmptyState kind="no-results" icon={<Search />} title="No matches" description="No agent matches “gemini” with these filters." action={<Button>Clear filters</Button>} />
        </div>
        <div>
          <EmptyState kind="unavailable" icon={<MessageSquare />} title="IM is unavailable" description="This Host does not serve conversations yet. Update Gian to use IM." />
        </div>
      </div>

      <div className="gal-island gal-grid2">
        <div className="gal-stage">
          <DialogPanel
            title="Delete “Morning triage digest”?"
            description="The schedule and its run history are removed. This can’t be undone."
            onClose={() => {}}
            footer={<><Button>Cancel</Button><Button variant="danger">Delete</Button></>}
          />
        </div>
        <div className="gal-stage gal-stage-toasts">
          <ToastCard tone="success" icon={<Check />} message="Launch settings saved" />
          <ToastCard tone="info" icon={<Undo2 />} message="Message deleted" action={<Button size="sm">Undo</Button>} dismissLabel="Dismiss" onDismiss={() => {}} />
          <ToastCard tone="warning" icon={<TriangleAlert />} title="Host is busy" message="Retrying in a few seconds." dismissLabel="Dismiss" onDismiss={() => {}} />
          <Button onClick={() => setDialogOpen(true)}>Open modal dialog</Button>
        </div>
      </div>

      <div className="gal-island">
        <Page variant="list">
          <Section title="Type roles">
              {TYPE_ROLES.map(([name, size, weight, lh, spec]) => (
                <div key={name} className="gal-type">
                  <span style={{ fontSize: `var(${size})`, fontWeight: `var(${weight})` as unknown as number, lineHeight: `var(${lh})` }}>{name} — Bots, Agents and Settings</span>
                  <code>{size} · {spec}</code>
                </div>
              ))}
              <div className="gal-type">
                <span style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--type-mono)' }}>Mono — claude --model opus</span>
                <code>--type-mono · 13 / 1.55</code>
              </div>
              <div className="gal-type">
                <span style={{ fontFamily: 'var(--font-serif)', fontSize: 'var(--fs-dialog)' }}>Instrument Serif <em>italic</em></span>
                <code>--font-serif</code>
              </div>
              <div className="gal-type">
                <span style={{ fontFamily: '"Manrope"', fontSize: 'var(--fs-text)' }}>Manrope (chat font option)</span>
                <code>Manrope</code>
              </div>
          </Section>
          <Section title="Radii">
            <div className="gal-wrap">
              {RADII.map(r => <div key={r} className="gal-radius" style={{ borderRadius: `var(${r})` }}><code>{r}</code></div>)}
            </div>
          </Section>
          <Section title="Surfaces and status">
            <div className="gal-wrap">
              {SURFACES.map(([name, v]) => <Swatch key={v} name={name} cssVar={v} />)}
              {['--accent', '--accent-hover', '--ok', '--warn', '--warn-text', '--danger', '--info', '--line-control', '--focus-ring', '--badge-bg'].map(v => <Swatch key={v} name={v.slice(2)} cssVar={v} />)}
            </div>
          </Section>
          <p className="gal-note">Skins registered: {SKIN_CATALOG.map(s => `${s.name} (translucency ${Math.round(s.translucency.minOpacity * 100)}–${Math.round(s.translucency.maxOpacity * 100)} %, default ${s.translucency.default ? 'on' : 'off'} at ${Math.round(s.translucency.defaultOpacity * 100)} %)`).join(' · ')}</p>
        </Page>
      </div>

      <Dialog
        open={dialogOpen}
        onClose={() => setDialogOpen(false)}
        size="md"
        title="Add an Agent"
        description="Pick a Proxy and a name. You can change both later."
        footer={<><Button onClick={() => setDialogOpen(false)}>Cancel</Button><Button variant="primary" onClick={() => setDialogOpen(false)}>Add Agent</Button></>}
      >
        <Card>
          <Row label="Name" htmlFor="gal-name" control={<input id="gal-name" className="gal-input" defaultValue="Claude Code" />} />
          <Row label="Proxy" control={<Select size="sm" defaultValue="claude" options={[{ value: 'claude', label: 'Claude Code' }, { value: 'codex', label: 'Codex' }]} />} />
        </div>
      </Dialog>
    </div>
  );
}

const GALLERY_CSS = `
html, body { overflow: auto !important; height: auto !important; }
#root { height: auto !important; }
.gal { display: flex; flex-direction: column; gap: 8px; padding: 8px; min-height: 100vh; }
.gal-island { background: var(--surface); border-radius: var(--r-lg); box-shadow: var(--shadow-1); padding-bottom: var(--space-4); }
.gal-ld { display: flex; height: 460px; padding: 0; }
.gal-grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: var(--space-4); padding: var(--space-4); }
.gal-wrap { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.gal-wrap + .gal-wrap { margin-top: var(--space-3); }
.gal-dots { display: inline-flex; align-items: center; gap: 8px; margin-left: 8px; }
.gal-note { color: var(--text-2); font-size: var(--type-small); margin: 8px 0; }
.gal-stage { position: relative; min-height: 260px; display: grid; place-items: center; border-radius: var(--r-md); background: var(--scrim); padding: var(--space-4); }
.gal-stage-toasts { background: var(--surface-inset); align-content: center; gap: var(--space-3); }
.gal-type { display: flex; align-items: baseline; justify-content: space-between; gap: var(--space-4); padding: 6px 0; color: var(--text); }
.gal-type code, .gal-swatch code, .gal-radius code { font: var(--type-caption) var(--font-mono); color: var(--text-3); }
.gal-radius { width: 112px; height: 64px; display: grid; place-items: end start; padding: 6px 8px; background: var(--surface-raised); box-shadow: var(--shadow-1); }
.gal-swatch { display: grid; gap: 4px; width: 112px; }
.gal-swatch span { height: 40px; border-radius: var(--r-sm); box-shadow: inset 0 0 0 1px var(--hairline); }
.gal-swatch small { display: grid; color: var(--text-2); font-size: var(--type-caption); }
.gal-input { height: 26px; padding: 0 10px; border: 0; border-radius: var(--r-sm); background: var(--surface-raised); box-shadow: inset 0 0 0 1px var(--line-control); }
`;

/** Mounts the gallery in place of the app harness (called for `?gallery=1`). */
export function mountGallery(): void {
  const params = new URLSearchParams(window.location.search);
  const theme = params.get('theme') ?? 'warm';
  document.body.setAttribute('data-theme', theme === 'dark' || theme === 'light' ? theme : 'warm');
  const accent = params.get('accent');
  if (accent) document.body.setAttribute('data-accent', accent);
  const style = document.createElement('style');
  style.textContent = GALLERY_CSS;
  document.head.appendChild(style);
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <LocaleProvider>
        <Gallery />
      </LocaleProvider>
    </StrictMode>,
  );
}
