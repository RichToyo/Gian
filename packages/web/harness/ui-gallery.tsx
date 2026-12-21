/**
 * 0.8.2 WS-2 primitives gallery: every shared UI primitive (src/ui/**) on
 * one page, for acceptance against docs/releases/0.8.2/design/system/
 * visual-language.md and skins/preview.html. Opened from the app harness:
 *   harness/app-conversations.html?gallery=1&theme=warm|light|dark
 * Optional `&accent=<preset>` (default: the page's, plum) and `&dialog=1`
 * (opens the modal Dialog over the gallery). Nothing leaves the browser.
 */
import { StrictMode, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  Bell, Bot, Check, Inbox, MessageSquare, Plug, Plus, Search, Settings, Sparkles, Trash2, TriangleAlert, Undo2, Zap,
} from 'lucide-react';
import { LocaleProvider } from '../src/i18n/index.js';
import {
  Badge, Button, Card, Chip, Dialog, DialogPanel, EmptyState, FilterChip, IconButton, ListDetail, ListRow,
  Page, PageHeader, Row, Section, Segmented, Select, Separator, StatusDot, Switch, ToastCard,
} from '../src/ui/index.js';
import { SKINS } from '../src/theme.js';
import '../src/styles/index.css';

const TYPE_ROLES = [
  ['Display', '--type-display', '--fw-display', '--lh-display', '24 / 1.2 / 680'],
  ['Title', '--type-title', '--fw-title', '--lh-title', '17 / 1.3 / 680'],
  ['Heading', '--type-heading', '--fw-heading', '--lh-heading', '15 / 1.35 / 650'],
  ['Body', '--type-body', '--fw-body', '--lh-body', '14 / 1.5 / 450'],
  ['Body small', '--type-small', '--fw-small', '--lh-small', '13 / 1.45 / 450'],
  ['Caption', '--type-caption', '--fw-caption', '--lh-caption', '12 / 1.35 / 550'],
  ['Micro', '--type-micro', '--fw-micro', '--lh-micro', '11 / 1.3 / 650'],
] as const;
const RADII = ['--r-xs', '--r-sm', '--r-md', '--r-lg', '--r-xl', '--r-pill'] as const;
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
            <Card>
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
            </Card>
          </Section>

          <Section title="Buttons" aside="32 / 26 px">
            <Card variant="padded">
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
            </Card>
          </Section>

          <Section title="Segmented, chips, badges and status">
            <Card variant="padded">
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
                <Chip tone="neutral">Idle</Chip>
                <Chip tone="accent">Default</Chip>
                <Chip tone="success" dot>Running</Chip>
                <Chip tone="warning" dot>Needs you</Chip>
                <Chip tone="danger" dot>Failed</Chip>
                <Chip tone="info" dot>Scheduled</Chip>
              </div>
              <div className="gal-wrap">
                <FilterChip pressed={filters.running} onPressedChange={running => setFilters(f => ({ ...f, running }))} count={3}>Running</FilterChip>
                <FilterChip pressed={filters.unread} onPressedChange={unread => setFilters(f => ({ ...f, unread }))} count={12}>Unread</FilterChip>
                <FilterChip pressed={filters.needs} onPressedChange={needs => setFilters(f => ({ ...f, needs }))}>Needs you</FilterChip>
                <Badge count={3} />
                <Badge count={128} />
                <span className="gal-dots">
                  <StatusDot tone="success" label="Online" />
                  <StatusDot tone="warning" label="Needs you" />
                  <StatusDot tone="danger" label="Error" />
                  <StatusDot tone="info" label="Scheduled" />
                  <StatusDot tone="neutral" label="Offline" />
                  <StatusDot tone="accent" label="Working" pulse />
                  <StatusDot tone="success" size="sm" />
                </span>
              </div>
            </Card>
          </Section>

          <Section title="Separators">
            <Card variant="padded">
              <p className="gal-note">Card rows above use the inset separator. Standalone:</p>
              <Separator />
              <p className="gal-note">Menu inset (10 px):</p>
              <Separator inset="menu" />
              <Separator label="3 replies" inset="menu" />
            </Card>
          </Section>
        </Page>
      </div>

      <div className="gal-island gal-ld" data-testid="ui-gallery-list-detail">
        <ListDetail
          listLabel="Agents"
          header={<PageHeader title="List-detail" description="Shared title row, list column, detail well." actions={<Button size="sm" variant="primary" icon={<Plus />}>Add</Button>} />}
          list={(
            <>
              {[
                { id: 'claude', title: 'Claude Code', subtitle: 'Ready · 2.1.40', tone: 'success' as const, chip: 'Ready', icon: <Sparkles /> },
                { id: 'codex', title: 'Codex (work)', subtitle: 'Runtime not found', tone: 'warning' as const, chip: 'Fix', icon: <Zap /> },
                { id: 'agy', title: 'Antigravity', subtitle: 'Turned off', tone: 'neutral' as const, chip: 'Off', icon: <Bot /> },
              ].map(item => (
                <ListRow
                  key={item.id}
                  title={item.title}
                  subtitle={item.subtitle}
                  selected={selected === item.id}
                  onClick={() => setSelected(item.id)}
                  leading={<span className="gal-tile">{item.icon}</span>}
                  trailing={<Chip tone={item.tone} dot>{item.chip}</Chip>}
                />
              ))}
              <ListRow compact title="Compact row" subtitle="48 px" leading={<span className="gal-tile gal-tile-sm"><Plug /></span>} trailing={<time>2m</time>} />
            </>
          )}
          detail={(
            <>
              <Section title="Defaults">
                <Card>
                  <Row label="Model" control={<Select size="sm" defaultValue="opus" options={[{ value: 'opus', label: 'Opus' }, { value: 'sonnet', label: 'Sonnet' }]} />} />
                  <Row label="Thinking" control={<Select size="sm" defaultValue="high" options={[{ value: 'high', label: 'High' }, { value: 'low', label: 'Low' }]} />} />
                </Card>
              </Section>
              <Section title="Launch command">
                <pre className="gal-well">claude --model opus --permission-mode default</pre>
              </Section>
            </>
          )}
        />
      </div>

      <div className="gal-island gal-grid2">
        <Card variant="padded">
          <EmptyState kind="empty" icon={<Bot />} title="No bots yet" description="Create a bot to give an Agent a name, a channel and its own workspace." action={<Button variant="primary" icon={<Plus />}>New bot</Button>} />
        </Card>
        <Card variant="padded">
          <EmptyState kind="cleared" icon={<Inbox />} title="All caught up" description="Nothing needs you right now." />
        </Card>
        <Card variant="padded">
          <EmptyState kind="no-results" icon={<Search />} title="No matches" description="No agent matches “gemini” with these filters." action={<Button>Clear filters</Button>} />
        </Card>
        <Card variant="padded">
          <EmptyState kind="unavailable" icon={<MessageSquare />} title="IM is unavailable" description="This Host does not serve conversations yet. Update Gian to use IM." />
        </Card>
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
            <Card variant="padded">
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
                <span style={{ fontFamily: 'var(--font-serif)', fontSize: 'var(--type-display)' }}>Instrument Serif <em>italic</em></span>
                <code>--font-serif</code>
              </div>
              <div className="gal-type">
                <span style={{ fontFamily: '"Manrope"', fontSize: 'var(--type-body)' }}>Manrope (chat font option)</span>
                <code>Manrope</code>
              </div>
            </Card>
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
          <p className="gal-note">Skins registered: {SKINS.map(s => `${s.name} (${s.kind}, translucency ${s.translucency.locked ? 'locked' : `adjustable ${Math.round(s.translucency.minOpacity * 100)}–${Math.round(s.translucency.maxOpacity * 100)} %, default ${s.translucency.default ? 'on' : 'off'} at ${Math.round(s.translucency.defaultOpacity * 100)} %`})`).join(' · ')}</p>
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
        </Card>
      </Dialog>
    </div>
  );
}

const GALLERY_CSS = `
html, body { overflow: auto !important; height: auto !important; }
#root { height: auto !important; }
.gal { display: flex; flex-direction: column; gap: var(--psd-inset); padding: var(--psd-inset); min-height: 100vh; }
.gal-island { background: var(--surface); border-radius: var(--r-lg); box-shadow: var(--shadow-1); padding-bottom: var(--space-4); }
.gal-ld { height: 460px; padding: 0; }
.gal-grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: var(--space-4); padding: var(--space-4); }
.gal-wrap { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
.gal-wrap + .gal-wrap { margin-top: var(--space-3); }
.gal-dots { display: inline-flex; align-items: center; gap: var(--space-2); margin-left: var(--space-2); }
.gal-note { color: var(--text-2); font-size: var(--type-small); margin: var(--space-2) 0; }
.gal-tile { width: 40px; height: 40px; border-radius: var(--r-md); display: grid; place-items: center; background: var(--accent-soft); color: var(--accent-text); }
.gal-tile svg { width: 20px; height: 20px; }
.gal-tile-sm { width: 32px; height: 32px; border-radius: var(--r-sm); }
.gal-tile-sm svg { width: 16px; height: 16px; }
.gal-well { margin: 0; padding: 10px 12px; border-radius: var(--r-sm); background: var(--code-bg); box-shadow: inset 0 0 0 1px var(--hairline-2); font: var(--type-mono)/var(--lh-mono) var(--font-mono); color: var(--text); white-space: pre-wrap; }
.gal-stage { position: relative; min-height: 260px; display: grid; place-items: center; border-radius: var(--r-md); background: var(--scrim); padding: var(--space-4); }
.gal-stage-toasts { background: var(--surface-inset); align-content: center; gap: var(--space-3); }
.gal-type { display: flex; align-items: baseline; justify-content: space-between; gap: var(--space-4); padding: 6px 0; color: var(--text); }
.gal-type code, .gal-swatch code, .gal-radius code { font: var(--type-caption) var(--font-mono); color: var(--text-3); }
.gal-radius { width: 112px; height: 64px; display: grid; place-items: end start; padding: 6px 8px; background: var(--surface-raised); box-shadow: var(--shadow-1); }
.gal-swatch { display: grid; gap: 4px; width: 112px; }
.gal-swatch span { height: 40px; border-radius: var(--r-sm); box-shadow: inset 0 0 0 1px var(--hairline); }
.gal-swatch small { display: grid; color: var(--text-2); font-size: var(--type-caption); }
.gal-input { height: var(--ctl-h-sm); padding: 0 10px; border: 0; border-radius: var(--r-sm); background: var(--surface-raised); box-shadow: inset 0 0 0 1px var(--line-control); }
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
