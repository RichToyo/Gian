/**
 * v0.8.5: fields, dialogs, toasts, banners, alerts and empty states in every
 * state and with very long names, over the app's page so that they stand in
 * its theme and take the width there is:
 *   harness/app-conversations.html?parts=1&…
 * `data-state` names a state that the shots script forces (`hover`,
 * `focus-visible`); the page itself shows the rest.
 */
import './clock.js';
import { createRoot } from 'react-dom/client';
import { CalendarClock, Hash } from 'lucide-react';
import type { ReactNode } from 'react';
import { LocaleProvider } from '../src/i18n/index.js';
import { Alert, Banner, Button, Checkbox, DialogPanel, EmptyLine, EmptyState, Field, Input, KeyHelp, PickList, PickRow, Radio, SearchInput, Select, Switch, TextArea, ToastCard } from '../src/ui/index.js';

const nothing = () => {};
const LONG = 'Quarterly-infrastructure-migration-and-rollback-rehearsal-for-the-payments-team (second attempt)';
const FACES = [{ value: 'a', label: 'Claude Opus' }, { value: 'b', label: LONG }];
const FORCED = ['hover', 'focus-visible'] as const;

function Group({ name, children }: { name: string; children: ReactNode }) {
  return <section style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 16, alignContent: 'start', minWidth: 0 }} data-group={name}><b style={{ color: 'var(--text-2)' }}>{name}</b>{children}</section>;
}

function Fields() {
  return (
    <>
      <Group name="One line">
        <Field label="Name" aside="optional" help="How you appear in IM."><Input defaultValue="Release Captain" /></Field>
        <Field label="Empty"><Input placeholder="e.g. launch-plan" /></Field>
        {FORCED.map(state => <Field key={state} label={state}><Input defaultValue="Release Captain" data-state={state} /></Field>)}
        <Field label="Locked"><Input defaultValue="Release Captain" disabled /></Field>
        <Field label="To read only"><Input defaultValue="Release Captain" readOnly /></Field>
        <Field label="Something is wrong" error="A channel with this name exists already. Choose another name." help="Letters, digits and dashes."><Input defaultValue="launch-plan" /></Field>
        <Field label={LONG} error={`“${LONG}” is too long.`}><Input defaultValue={LONG} /></Field>
        <Field label="A path"><Input code defaultValue="/opt/tools/codex-wrapper.sh" /></Field>
        <Field label="Small and large"><Input size="sm" defaultValue="28 px" /></Field>
        <Input size="lg" aria-label="Large" defaultValue="44 px" />
        <SearchInput value="" onValueChange={nothing} placeholder="Search bots" />
        <SearchInput value="Release" onValueChange={nothing} placeholder="Search bots" size="sm" />
      </Group>
      <Group name="Several lines, choices, ticks and switches">
        <Field label="Standing instructions" help="How this bot should work."><TextArea defaultValue={'Triage the inbox and draft replies.\nKeep it short.'} /></Field>
        <Field label="Empty"><TextArea placeholder="What it should do" /></Field>
        <Field label="Something is wrong" error="Say what it should do."><TextArea /></Field>
        <Field label="Agent"><Select value="a" options={FACES} onValueChange={nothing} /></Field>
        <Field label="A long value"><Select value="b" options={FACES} onValueChange={nothing} /></Field>
        <Field label="Nothing chosen"><Select value="" options={FACES} placeholder="Choose an agent" onValueChange={nothing} /></Field>
        <Field label="Locked"><Select value="a" options={FACES} onValueChange={nothing} disabled /></Field>
        <Field label="Something is wrong" error="This agent has been deleted."><Select value="a" options={FACES} onValueChange={nothing} /></Field>
        <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
          <Select size="sm" aria-label="Small" value="a" options={FACES} onValueChange={nothing} />
          {FORCED.map(state => <Select key={state} aria-label={state} value="a" options={FACES} onValueChange={nothing} data-state={state} />)}
        </div>
        <Field group label="Tick" error="Choose at least one.">
          <Checkbox defaultChecked>Inbox</Checkbox><Checkbox help="It is asked before each release.">{LONG}</Checkbox><Checkbox disabled defaultChecked>Locked</Checkbox>
        </Field>
        <Field group label="One of several"><Radio name="run" defaultChecked>Run once after a miss</Radio><Radio name="run">Skip missed runs</Radio><Radio name="run" disabled>Locked</Radio></Field>
        <div style={{ display: 'flex', gap: 16, alignItems: 'center' }}>
          <Switch checked label="On" /><Switch checked={false} label="Off" /><Switch checked disabled label="On, locked" /><Switch checked={false} disabled label="Off, locked" />
          {FORCED.map(state => <Switch key={state} checked label={state} data-state={state} />)}
        </div>
      </Group>
    </>
  );
}

const buttons = (main: string, danger = false) => <><Button>Cancel</Button><Button variant={danger ? 'danger' : 'primary'}>{main}</Button></>;
function Dialogs() {
  return (
    <>
      <Group name="Dialogs">
        <DialogPanel size="sm" title="Delete Inbox?" description="The bot stops for good. Its conversation, Task and Workers stay as history." onClose={nothing} footer={buttons('Delete bot', true)} />
        <DialogPanel size="sm" title={`Delete “${LONG}”?`} description={`${LONG} stops for good.`} onClose={nothing} footer={buttons('Delete bot', true)} />
        <DialogPanel title="New channel" onClose={nothing} onSubmit={nothing} error="The Host refused it: a channel with this name exists already." footer={<><Button className="is-apart">Browse and join channels</Button>{buttons('Create channel')}</>}>
          <Field label="Name"><Input defaultValue={LONG} /></Field>
          <PickList>
            <PickRow icon={<Hash />} name="launch-plan" sub="3 members" end="Join" />
            <PickRow icon={<Hash />} name={LONG} sub={LONG} end="Join" picked />
          </PickList>
        </DialogPanel>
        <DialogPanel title="New channel" busy onClose={nothing} onSubmit={nothing} footer={<><Button>Cancel</Button><Button variant="primary" busy>Creating…</Button></>}>
          <Field label="Name"><Input defaultValue="launch-plan" /></Field>
          <Checkbox defaultChecked>Inbox</Checkbox>
          <Select aria-label="Agent" value="a" options={FACES} onValueChange={nothing} />
        </DialogPanel>
        <DialogPanel title="A long text" className="is-long" style={{ maxHeight: 300 }} onClose={nothing} footer={buttons('Save')}>
          {['What it is about', 'What it needs', 'Who hears of it', 'What happens after'].map(label => <Field key={label} label={label}><TextArea /></Field>)}
        </DialogPanel>
      </Group>
      <Group name="Toasts, banners, alerts and empty states">
        {(['info', 'success', 'warning', 'error'] as const).map(tone => <ToastCard key={tone} tone={tone} message="The change may not have been applied. Check again in a moment." onDismiss={nothing} />)}
        <ToastCard message="Message deleted" action={{ label: 'Undo', run: nothing }} onDismiss={nothing} />
        <ToastCard tone="error" title={`Could not remove “${LONG}”`} message="The Host refused the request." action={{ label: 'Try again', run: nothing }} onDismiss={nothing} />
        {(['neutral', 'info', 'success', 'warning', 'danger'] as const).map(tone => <Banner key={tone} tone={tone} action={<Button size="sm">Try again</Button>}>The Host has been away for a while. What you see may be old.</Banner>)}
        {(['neutral', 'info', 'success', 'warning', 'danger'] as const).map(tone => <Alert key={tone} tone={tone} title={tone === 'danger' ? LONG : 'Proxy is too old'} action={<Button size="sm">Update</Button>}>Version 0.7.4 can’t start this agent.</Alert>)}
        <Alert small tone="danger">Couldn’t save. What you typed is still here.</Alert>
        <EmptyState kind="empty" icon={<CalendarClock />} title="No automations yet" description="An automation sends a prompt to a bot at the time you say." action={<Button variant="primary">New automation</Button>} />
        <EmptyLine>Nothing matches “{LONG}”.</EmptyLine>
        <KeyHelp />
      </Group>
    </>
  );
}

export function mountParts(): void {
  const at = document.body.appendChild(document.createElement('div'));
  createRoot(at).render(
    <LocaleProvider>
      <div data-testid="parts" style={{ position: 'fixed', zIndex: 900, inset: 0, overflow: 'auto', padding: 24, boxSizing: 'border-box', background: 'var(--surface)', color: 'var(--text)', font: '400 15px/22px var(--font-sans)', display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(300px, 100%), 1fr))', gap: 32 }}>
        <Fields /><Dialogs />
      </div>
    </LocaleProvider>,
  );
}
