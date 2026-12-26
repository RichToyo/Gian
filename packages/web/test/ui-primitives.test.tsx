// 0.8.2 WS-2 shared UI primitives (src/ui/**): roles, keyboard and the
// class contract ui.css styles. Visual acceptance is the harness gallery
// (harness/app-conversations.html?gallery=1), not these tests.

import { readdirSync, readFileSync } from 'node:fs';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { LocaleProvider } from '../src/i18n/index.js';
import {
  Badge, Button, Card, Chip, Dialog, EmptyState, FilterChip, IconButton, ListDetail, ListRow,
  PageHeader, Row, Section, Segmented, Select, Separator, StatusDot, Switch, ToastCard, ToastRegion,
} from '../src/ui/index.js';

afterEach(() => cleanup());

describe('Button and IconButton', () => {
  it('renders variants and sizes as classes and defaults to type=button', () => {
    render(<><Button variant="primary" size="sm">Save</Button><Button>Cancel</Button></>);
    const save = screen.getByRole('button', { name: 'Save' });
    expect(save.className).toBe('ui-btn ui-btn-primary ui-btn-sm');
    expect(save.getAttribute('type')).toBe('button');
    expect(screen.getByRole('button', { name: 'Cancel' }).className).toBe('ui-btn ui-btn-secondary');
  });

  it('gives icon-only buttons an accessible name and a tooltip', () => {
    render(<IconButton label="Search" icon={<svg />} />);
    const button = screen.getByRole('button', { name: 'Search' });
    expect(button.getAttribute('title')).toBe('Search');
  });
});

describe('PageHeader, Section, Card, Row, Separator', () => {
  it('renders one Display title with description and actions', () => {
    render(<PageHeader title="Agents" description="Your coding agents." actions={<Button>Add</Button>} />);
    expect(screen.getByRole('heading', { level: 1, name: 'Agents' })).toBeTruthy();
    expect(screen.getByText('Your coding agents.').className).toBe('ui-page-description');
  });

  it('labels a section by its title and lays rows inside a card', () => {
    render(
      <Section title="Notifications">
        <Card>
          <Row label="Sounds" help="Off by default." labelId="sounds" control={<Switch checked={false} aria-labelledby="sounds" />} />
          <Row label="Banner" control={<Switch checked label="Banner" />} />
        </Card>
      </Section>,
    );
    expect(screen.getByRole('region', { name: 'Notifications' })).toBeTruthy();
    expect(screen.getByRole('switch', { name: 'Sounds' })).toBeTruthy();
    expect(screen.getByRole('switch', { name: 'Banner' })).toBeTruthy();
    expect(document.querySelectorAll('.ui-card > .ui-row')).toHaveLength(2);
  });

  it('links a native control to its row label', () => {
    render(<Row label="Open at launch" htmlFor="launch" control={<Select id="launch" options={[{ value: 'im', label: 'IM' }]} />} />);
    expect(screen.getByRole('combobox', { name: 'Open at launch' })).toBeTruthy();
  });

  it('renders an inset separator, optionally labelled', () => {
    render(<><Separator /><Separator inset="menu" label="3 replies" /></>);
    const [plain, labelled] = screen.getAllByRole('separator');
    expect(plain!.className).toBe('ui-sep');
    expect(labelled!.className).toBe('ui-sep ui-sep-menu ui-sep-labelled');
    expect(labelled!.textContent).toBe('3 replies');
  });
});

describe('Switch', () => {
  it('toggles through onCheckedChange and reports aria-checked', () => {
    function Harness() {
      const [on, setOn] = useState(false);
      return <Switch checked={on} onCheckedChange={setOn} label="Notifications" />;
    }
    render(<Harness />);
    const control = screen.getByRole('switch', { name: 'Notifications' });
    expect(control.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(control);
    expect(control.getAttribute('aria-checked')).toBe('true');
  });

  it('does not toggle when disabled', () => {
    const onChange = vi.fn();
    render(<Switch checked={false} onCheckedChange={onChange} label="Off" disabled />);
    fireEvent.click(screen.getByRole('switch', { name: 'Off' }));
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe('Segmented', () => {
  function Harness({ role }: { role?: 'radiogroup' | 'tablist' }) {
    const [value, setValue] = useState<'a' | 'b' | 'c'>('a');
    return (
      <Segmented
        label="Mode"
        role={role}
        value={value}
        onValueChange={setValue}
        options={[{ value: 'a', label: 'System' }, { value: 'b', label: 'Light', disabled: true }, { value: 'c', label: 'Dark' }]}
      />
    );
  }

  it('is a radiogroup with one tab stop and arrow keys that skip disabled items', () => {
    render(<Harness />);
    expect(screen.getByRole('radiogroup', { name: 'Mode' })).toBeTruthy();
    const system = screen.getByRole('radio', { name: 'System' });
    const dark = screen.getByRole('radio', { name: 'Dark' });
    expect(system.getAttribute('aria-checked')).toBe('true');
    expect(system.tabIndex).toBe(0);
    expect(dark.tabIndex).toBe(-1);
    fireEvent.keyDown(system, { key: 'ArrowRight' });
    expect(dark.getAttribute('aria-checked')).toBe('true');
    expect(document.activeElement).toBe(dark);
    fireEvent.keyDown(dark, { key: 'Home' });
    expect(system.getAttribute('aria-checked')).toBe('true');
    fireEvent.keyDown(system, { key: 'End' });
    expect(dark.getAttribute('aria-checked')).toBe('true');
  });

  it('uses tabs with aria-selected when it switches views', () => {
    render(<Harness role="tablist" />);
    expect(screen.getByRole('tablist', { name: 'Mode' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'System' }).getAttribute('aria-selected')).toBe('true');
  });

  it('locked: nothing can be picked, but the selected segment keeps the tab stop and the description is within reach', () => {
    const onValueChange = vi.fn();
    render(
      <>
        <p id="why">Off for now.</p>
        <Segmented
          label="Mode" describedBy="why" locked value="b" onValueChange={onValueChange}
          options={[{ value: 'a', label: 'System' }, { value: 'b', label: 'Light' }]}
        />
      </>,
    );
    const group = screen.getByRole('radiogroup', { name: 'Mode' });
    expect(group).toHaveAttribute('aria-disabled', 'true');
    expect(group).toHaveAccessibleDescription('Off for now.');
    const light = screen.getByRole('radio', { name: 'Light' });
    expect(light.tabIndex).toBe(0);
    expect(light).not.toBeDisabled();
    fireEvent.click(screen.getByRole('radio', { name: 'System' }));
    fireEvent.keyDown(light, { key: 'ArrowLeft' });
    expect(onValueChange).not.toHaveBeenCalled();
  });
});

describe('Chip, FilterChip, Badge, StatusDot', () => {
  it('maps tones to classes', () => {
    render(<Chip tone="warning" dot>Needs you</Chip>);
    expect(screen.getByText('Needs you').className).toBe('ui-chip ui-tone-warning');
  });

  it('toggles a filter chip through aria-pressed', () => {
    const onPressedChange = vi.fn();
    render(<FilterChip pressed={false} onPressedChange={onPressedChange} count={3}>Running</FilterChip>);
    const chip = screen.getByRole('button', { name: 'Running 3' });
    expect(chip.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(chip);
    expect(onPressedChange).toHaveBeenCalledWith(true);
  });

  it('caps badge counts', () => {
    render(<Badge count={128} />);
    expect(screen.getByText('99+')).toBeTruthy();
  });

  it('labels a status dot only when it carries meaning', () => {
    render(<><StatusDot tone="success" label="Online" /><StatusDot tone="danger" /></>);
    expect(screen.getByRole('img', { name: 'Online' })).toBeTruthy();
    expect(document.querySelectorAll('.ui-dot[aria-hidden="true"]')).toHaveLength(1);
  });
});

describe('EmptyState', () => {
  it('renders kind, title, description and one action', () => {
    render(<EmptyState kind="no-results" title="No matches" description="Try another filter." action={<Button>Clear filters</Button>} />);
    expect(document.querySelector('.ui-empty')!.getAttribute('data-kind')).toBe('no-results');
    expect(screen.getByRole('heading', { name: 'No matches' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Clear filters' })).toBeTruthy();
  });
});

describe('Dialog', () => {
  function Harness({ onClose }: { onClose: () => void }) {
    return (
      <LocaleProvider>
        <button type="button">Opener</button>
        <Dialog
          open
          onClose={onClose}
          title="Delete schedule?"
          description="This can’t be undone."
          footer={<><Button>Cancel</Button><Button variant="danger">Delete</Button></>}
        />
      </LocaleProvider>
    );
  }

  it('is a labelled modal portaled to body with focus inside', () => {
    render(<Harness onClose={() => {}} />);
    const dialog = screen.getByRole('dialog', { name: 'Delete schedule?' });
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(dialog.getAttribute('aria-describedby')).toBeTruthy();
    expect(dialog.closest('.ui-scrim')!.parentElement).toBe(document.body);
    // Without a body or [autofocus], focus goes to the footer's first button.
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Cancel' }));
  });

  it('focuses the first body control when there is one', () => {
    render(
      <LocaleProvider>
        <Dialog open onClose={() => {}} title="Rename" footer={<Button>Cancel</Button>}>
          <input aria-label="Name" />
        </Dialog>
      </LocaleProvider>,
    );
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Name' }));
  });

  it('closes on Escape, the close button and the scrim', () => {
    const onClose = vi.fn();
    render(<Harness onClose={onClose} />);
    const dialog = screen.getByRole('dialog');
    fireEvent.keyDown(dialog, { key: 'Escape' });
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    fireEvent.pointerDown(dialog.closest('.ui-scrim')!);
    expect(onClose).toHaveBeenCalledTimes(3);
  });

  it('keeps Tab inside the dialog', () => {
    render(<Harness onClose={() => {}} />);
    const close = screen.getByRole('button', { name: 'Close' });
    const del = screen.getByRole('button', { name: 'Delete' });
    act(() => del.focus());
    fireEvent.keyDown(del, { key: 'Tab' });
    expect(document.activeElement).toBe(close);
    fireEvent.keyDown(close, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(del);
  });

  it('renders nothing when closed', () => {
    render(<LocaleProvider><Dialog open={false} onClose={() => {}} title="Hidden" /></LocaleProvider>);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  // WS-7: the frame is a shrink-to-fit grid item, so a percentage width on
  // the panel resolves against a frame already as wide as the content's
  // max-content and leaves the panel off-centre. Widths are fixed, capped
  // by max-width (the centring itself is checked on the harness sheets).
  it('sizes every dialog panel with a fixed width, never a percentage', () => {
    const offenders: string[] = [];
    for (const file of readdirSync('src/styles').filter(name => name.endsWith('.css'))) {
      const css = readFileSync(`src/styles/${file}`, 'utf8');
      for (const match of css.matchAll(/([^{}]*\.ui-dialog[^{}]*)\{([^}]*)\}/g)) {
        if (/(^|[\s;])width:[^;]*%/.test(match[2]!)) offenders.push(`${file}: ${match[1]!.trim()}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});

describe('ListDetail and ListRow', () => {
  it('lays out a labelled list and a detail with the selected row marked', () => {
    render(
      <ListDetail
        listLabel="Agents"
        listWidth={300}
        header={<PageHeader title="Agents" />}
        list={<><ListRow title="Claude Code" subtitle="Ready" selected /><ListRow title="Codex" /></>}
        detail={<p>Detail</p>}
      />,
    );
    expect(screen.getByRole('navigation', { name: 'Agents' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Claude Code Ready' }).getAttribute('aria-current')).toBe('true');
    expect(screen.getByRole('button', { name: 'Codex' }).getAttribute('aria-current')).toBeNull();
    expect((document.querySelector('.ui-ld') as HTMLElement).style.getPropertyValue('--ui-ld-list-w')).toBe('300px');
  });
});

describe('Toast primitives', () => {
  it('renders an inverse toast card with one action and a dismiss button', () => {
    const onDismiss = vi.fn();
    render(
      <ToastRegion>
        <ToastCard tone="success" message="Saved" action={<Button size="sm">Undo</Button>} dismissLabel="Dismiss" onDismiss={onDismiss} />
      </ToastRegion>,
    );
    expect(document.querySelector('.ui-toast-region')!.getAttribute('aria-live')).toBe('polite');
    expect(screen.getByRole('status').className).toBe('ui-toast ui-toast-success');
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});
