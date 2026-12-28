/**
 * What every dialog does with the focus, the keys and the pointer (v0.8.5).
 * Only src/ui/Dialog.tsx draws one (ui-one-dialog.test.ts), so what holds here
 * holds for all of them; a dialog differs by its props alone, and each of
 * those has its row or its case.
 */
import { readFileSync } from 'node:fs';
import { useRef, useState, type ReactNode } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { __resetFeedback, confirm } from '../src/feedback.js';
import { Toaster } from '../src/components/Toaster.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { Button, Dialog, DialogPanel, EmptyLine, Field, Input, Select, Switch, TextArea, type DialogProps } from '../src/ui/index.js';

afterEach(() => { __resetFeedback(); });

const inApp = (node: ReactNode) => render(<LocaleProvider locale="en">{node}</LocaleProvider>);
const footer = (run?: () => void) => <><Button>Cancel</Button><Button variant="primary" type={run ? 'button' : 'submit'} data-testid="main" onClick={run}>Save</Button></>;
const pressBeside = () => { const beside = [...document.querySelectorAll('.ui-scrim')].at(-1)!; fireEvent.pointerDown(beside); fireEvent.click(beside); };
const options = [{ value: 'a', label: 'Alpha' }, { value: 'b', label: 'Beta' }];

type Case = Partial<DialogProps> & { body?: ReactNode; ask?: boolean };
/** What is in the dialog, then: where the focus starts, whether Enter there
 *  does the main action, and what Escape and a press beside it do. */
const TABLE: [string, Case, { focus: string; enter: boolean; leave: 'closes' | 'asks' | 'stays' }][] = [
  ['a question', { ask: true }, { focus: 'main', enter: true, leave: 'closes' }],
  ['a question with the focus on the harmless button', { ask: true, footer: <><Button data-autofocus data-testid="no">Cancel</Button><Button variant="danger" data-testid="main">Delete</Button></> }, { focus: 'no', enter: false, leave: 'closes' }],
  ['one line to fill in', { body: <Input data-testid="line" aria-label="Name" defaultValue="Old" /> }, { focus: 'line', enter: true, leave: 'closes' }],
  ['a text of several lines', { body: <TextArea data-testid="text" aria-label="Text" /> }, { focus: 'text', enter: false, leave: 'closes' }],
  ['a select first', { body: <Select data-testid="select" aria-label="Model" value="a" options={options} onValueChange={() => {}} /> }, { focus: 'select', enter: true, leave: 'closes' }],
  ['a box to tick before the field', { body: <><input type="checkbox" aria-label="Keep" /><Input data-testid="line" aria-label="Name" /></> }, { focus: 'line', enter: true, leave: 'closes' }],
  ['a first field that is locked', { body: <><Input aria-label="Host" disabled /><Input data-testid="line" aria-label="Name" /></> }, { focus: 'line', enter: true, leave: 'closes' }],
  ['a switch alone', { body: <Switch checked label="On" data-testid="switch" /> }, { focus: 'main', enter: true, leave: 'closes' }],
  ['something that would be lost', { unsaved: true, body: <Input data-testid="line" aria-label="Name" /> }, { focus: 'line', enter: true, leave: 'asks' }],
  ['only its own buttons close it', { stays: true, body: <Input data-testid="line" aria-label="Name" /> }, { focus: 'line', enter: false, leave: 'stays' }],
  ['only its own buttons close it, and there is nothing to type', { stays: true, ask: true }, { focus: 'main', enter: true, leave: 'stays' }],
  ['another way out as the only button', { body: <Input data-testid="line" aria-label="Find" />, footer: <Button data-testid="main">Create one instead</Button> }, { focus: 'line', enter: false, leave: 'closes' }],
  ['it came by itself', { unasked: true, ask: true, hideClose: true }, { focus: 'frame', enter: false, leave: 'stays' }],
];

describe('focus, Enter, Escape and a press beside it', () => {
  it.each(TABLE)('%s', async (_, { body, ask, ...props }, expected) => {
    const done = vi.fn();
    const closed = vi.fn();
    const user = userEvent.setup();
    const show = () => inApp(
      <Dialog title="A dialog" onClose={closed} footer={footer(ask ? done : undefined)} {...(!ask && { onSubmit: done })} {...props}
              onClickCapture={event => { if ((event.target as Element).closest('[data-testid="main"]') && props.footer) done(); }}>{body}</Dialog>,
    );
    let view = show();
    const at = document.activeElement as HTMLElement;
    expect(at.dataset.testid ?? (at.matches('.ui-dialog-frame') ? 'frame' : at.outerHTML)).toBe(expected.focus);
    await user.keyboard('{Enter}');
    expect(done).toHaveBeenCalledTimes(expected.enter ? 1 : 0);
    closed.mockClear();
    for (const leave of [() => user.keyboard('{Escape}'), async () => { pressBeside(); }]) {
      view.unmount();
      view = show();
      await leave();
      expect(closed).toHaveBeenCalledTimes(expected.leave === 'closes' ? 1 : 0);
      expect(screen.queryByTestId('dialog-discard') !== null).toBe(expected.leave === 'asks');
      closed.mockClear();
    }
  });

  it('no key from a terminal in it ends a sign-in', async () => {
    const ended = vi.fn();
    const user = userEvent.setup();
    inApp(<Dialog stays title="Sign in" onClose={ended} footer={<Button variant="primary" onClick={ended}>Close terminal</Button>}><TextArea aria-label="Terminal" /></Dialog>);
    expect(screen.getByRole('textbox')).toHaveFocus();
    await user.keyboard('{Enter}{Meta>}{Enter}{/Meta}{Control>}{Enter}{/Control}{Escape}');
    expect(ended).not.toHaveBeenCalled();
  });

  it('Enter with ⌘ sends a text of several lines; without it, it is a new line', async () => {
    const done = vi.fn();
    const user = userEvent.setup();
    inApp(<Dialog title="A dialog" onClose={() => {}} onSubmit={done} footer={footer()}><TextArea aria-label="Text" /></Dialog>);
    await user.keyboard('one{Enter}two');
    expect(screen.getByRole('textbox')).toHaveValue('one\ntwo');
    expect(done).not.toHaveBeenCalled();
    await user.keyboard('{Meta>}{Enter}{/Meta}');
    expect(done).toHaveBeenCalledTimes(1);
  });

  it('Enter and Escape of an input method are its own', () => {
    const done = vi.fn();
    const closed = vi.fn();
    inApp(<Dialog title="A dialog" onClose={closed} onSubmit={done} footer={footer()}><Input aria-label="Name" /></Dialog>);
    const line = screen.getByRole('textbox');
    fireEvent.keyDown(line, { key: 'Enter', isComposing: true });
    fireEvent.keyDown(line, { key: 'Enter', keyCode: 229 });
    fireEvent.keyDown(line, { key: 'Escape', isComposing: true });
    expect([done.mock.calls.length, closed.mock.calls.length]).toEqual([0, 0]);
    fireEvent.keyDown(line, { key: 'Enter' });
    expect(done).toHaveBeenCalledTimes(1);
  });

  it('Enter on another button is that button, and a key still held down from before is no answer', async () => {
    const done = vi.fn();
    const cancel = vi.fn();
    inApp(<Dialog title="Delete?" onClose={() => {}} footer={<><Button onClick={cancel}>Cancel</Button><Button variant="danger" onClick={done}>Delete</Button></>} />);
    // On the button itself: the browser would press it, so the key is taken away.
    expect(fireEvent.keyDown(document.activeElement!, { key: 'Enter', repeat: true })).toBe(false);
    act(() => { document.querySelector<HTMLElement>('.ui-dialog-frame')!.focus(); });
    fireEvent.keyDown(document.activeElement!, { key: 'Enter', repeat: true });
    expect(done).not.toHaveBeenCalled();
    screen.getByRole('button', { name: 'Cancel' }).focus();
    await userEvent.keyboard('{Enter}');
    expect([cancel.mock.calls.length, done.mock.calls.length]).toEqual([1, 0]);
  });

  it('Enter does nothing while the main button is greyed', async () => {
    const done = vi.fn();
    inApp(<Dialog title="New" onClose={() => {}} onSubmit={done} footer={<Button variant="primary" type="submit" disabled>Create</Button>}><Input aria-label="Name" /></Dialog>);
    await userEvent.keyboard('{Enter}');
    expect(done).not.toHaveBeenCalled();
  });

  it('a press that starts in the dialog and ends beside it closes nothing, nor does one the other way round', () => {
    const closed = vi.fn();
    inApp(<Dialog title="A dialog" onClose={closed} footer={footer()}><p>Text somebody selects</p></Dialog>);
    const beside = document.querySelector('.ui-scrim')!;
    // The browser gives the click to what both ends have in common.
    fireEvent.pointerDown(screen.getByText('Text somebody selects'));
    fireEvent.click(beside);
    fireEvent.pointerDown(beside);
    fireEvent.click(screen.getByText('Text somebody selects'));
    fireEvent.click(beside);
    expect(closed).not.toHaveBeenCalled();
  });

  it('Tab stays in it, both ways', async () => {
    const user = userEvent.setup();
    inApp(<><button type="button">Behind it</button><Dialog title="A dialog" onClose={() => {}} onSubmit={() => {}} footer={footer()}><Input aria-label="Name" /></Dialog></>);
    const stops = ['Name', 'Cancel', 'Save', 'Close', 'Name'];
    for (const [index, name] of stops.entries()) {
      if (index) await user.tab();
      expect(document.activeElement).toHaveAccessibleName(name);
    }
    await user.tab({ shift: true });
    expect(document.activeElement).toHaveAccessibleName('Close');
    await user.tab({ shift: true });
    expect(document.activeElement).toHaveAccessibleName('Save');
    act(() => { document.querySelector<HTMLElement>('.ui-dialog-frame')!.focus(); });
    await user.tab({ shift: true });
    expect(document.activeElement).toHaveAccessibleName('Save');
  });
});

describe('back to where the focus was', () => {
  function Rows({ gone = false }: { gone?: boolean }) {
    const [open, setOpen] = useState(false);
    const [rows, setRows] = useState(['One', 'Two']);
    const close = () => { setOpen(false); if (gone) setRows(['One']); };
    return (
      <>
        <button type="button">Elsewhere</button>
        <ul>{rows.map(row => <li key={row}><button type="button" onClick={() => setOpen(true)}>{row}</button></li>)}</ul>
        <Dialog open={open} title="Delete Two?" onClose={() => setOpen(false)} footer={<Button variant="danger" onClick={close}>Delete</Button>} />
      </>
    );
  }

  it('the button that opened it', async () => {
    const user = userEvent.setup();
    inApp(<Rows />);
    await user.click(screen.getByRole('button', { name: 'Two' }));
    await user.keyboard('{Escape}');
    expect(screen.getByRole('button', { name: 'Two' })).toHaveFocus();
  });

  it('when that is gone, the nearest thing still there', async () => {
    const user = userEvent.setup();
    inApp(<Rows gone />);
    await user.click(screen.getByRole('button', { name: 'Two' }));
    await user.keyboard('{Enter}');
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Two' })).toBeNull());
    expect(screen.getByRole('button', { name: 'One' })).toHaveFocus();
  });
});

describe('a button that is locked at the wrong moment', () => {
  it('starts on it as soon as it is free, never on the close button', () => {
    const dialog = (ready: boolean, main = true) => (
      <LocaleProvider locale="en">
        <Dialog title="Copy it" onClose={() => {}} footer={<Button variant="primary" data-testid="main" disabled={!main}>Next</Button>}>
          <Button data-autofocus data-testid="copy" disabled={!ready}>Copy</Button>
        </Dialog>
      </LocaleProvider>
    );
    const view = render(dialog(false));
    expect(document.querySelector('.ui-dialog-frame')).toHaveFocus();
    view.rerender(dialog(true));
    expect(screen.getByTestId('copy')).toHaveFocus();
    screen.getByTestId('main').focus();
    view.rerender(dialog(false));
    view.rerender(dialog(true));
    expect(screen.getByTestId('main')).toHaveFocus();
  });

  it('leaves the focus where somebody has put it meanwhile', () => {
    const dialog = (ready: boolean) => (
      <LocaleProvider locale="en">
        <Dialog title="Copy it" onClose={() => {}} footer={<Button data-testid="other">Back</Button>}><Button data-autofocus data-testid="copy" disabled={!ready}>Copy</Button></Dialog>
      </LocaleProvider>
    );
    const view = render(dialog(false));
    screen.getByTestId('other').focus();
    view.rerender(dialog(true));
    expect(screen.getByTestId('other')).toHaveFocus();
  });

  it('nothing to fill in and nothing to save yet: the focus is on the dialog, and Enter does nothing', async () => {
    const closed = vi.fn();
    const user = userEvent.setup();
    inApp(<Dialog title="Tokens" onClose={closed} footer={<><Button onClick={closed}>Cancel</Button><Button variant="primary" disabled>Save</Button></>}><Button>Replace</Button></Dialog>);
    expect(document.querySelector('.ui-dialog-frame')).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(closed).not.toHaveBeenCalled();
  });

  it('"Save" is locked by its own press while the question is open: the focus still goes back to it', async () => {
    function Page() {
      const [saving, setSaving] = useState(false);
      const [asking, setAsking] = useState(false);
      return (
        <>
          <button type="button">Elsewhere</button>
          <button type="button" disabled={saving} onClick={() => { setSaving(true); setTimeout(() => setAsking(true), 20); }}>Save</button>
          <Dialog open={asking} title="Restart?" onClose={() => { setAsking(false); setTimeout(() => setSaving(false), 0); }} footer={<Button variant="primary">Restart</Button>} />
        </>
      );
    }
    const user = userEvent.setup();
    inApp(<Page />);
    const save = screen.getByRole('button', { name: 'Save' });
    await user.click(save);
    // The browser takes the focus from a button that is locked; jsdom doesn't.
    const nowhere = vi.spyOn(document, 'activeElement', 'get').mockReturnValue(document.body);
    await screen.findByRole('dialog');
    nowhere.mockRestore();
    document.querySelector<HTMLElement>('.ui-dialog-frame')!.focus();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(save).toHaveFocus());
  });
});

describe('one over the other', () => {
  it('Escape and a press beside close only the upper one, and the focus goes back into the lower', async () => {
    const lower = vi.fn();
    const user = userEvent.setup();
    inApp(<><Toaster /><Dialog title="Lower" onClose={lower} footer={<Button data-testid="ask" onClick={() => void confirm({ message: 'Upper?' })}>Ask</Button>}><Input aria-label="Name" /></Dialog></>);
    for (const leave of [() => user.keyboard('{Escape}'), async () => { pressBeside(); }]) {
      await user.click(screen.getByTestId('ask'));
      expect(screen.getByRole('alertdialog')).toBeInTheDocument();
      await leave();
      expect(screen.queryByRole('alertdialog')).toBeNull();
      expect(lower).not.toHaveBeenCalled();
      expect(screen.getByTestId('ask')).toHaveFocus();
    }
    // The focus is nowhere: what had it is gone. The keys are still for the upper.
    await user.click(screen.getByTestId('ask'));
    act(() => { (document.activeElement as HTMLElement).blur(); });
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(lower).not.toHaveBeenCalled();
    await user.keyboard('{Escape}');
    expect(lower).toHaveBeenCalledTimes(1);
  });
});

describe('what somebody has typed', () => {
  function Form({ onClose, onSubmit = () => {} }: { onClose: () => void; onSubmit?: () => void }) {
    const [name, setName] = useState('Old');
    const [query, setQuery] = useState('');
    return (
      <Dialog title="Rename" onClose={onClose} onSubmit={onSubmit} footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" type="submit">Rename</Button></>}>
        <Input aria-label="Name" value={name} onChange={event => setName(event.target.value)} />
        <Input aria-label="Find" type="search" value={query} onChange={event => setQuery(event.target.value)} />
      </Dialog>
    );
  }

  it('is asked about once before Escape, a press beside or the close button throws it away', async () => {
    const closed = vi.fn();
    const user = userEvent.setup();
    inApp(<Form onClose={closed} />);
    await user.type(screen.getByRole('textbox', { name: 'Name' }), 'er');
    for (const leave of [() => user.keyboard('{Escape}'), async () => { pressBeside(); }, () => user.click(screen.getByRole('button', { name: 'Close' }))]) {
      await leave();
      expect(within(screen.getByTestId('dialog-discard')).getByRole('heading')).toHaveTextContent('Discard what you typed?');
      // The focus is on the harmless button, and Escape is it too.
      expect(screen.getByTestId('dialog-keep')).toHaveFocus();
      await user.keyboard('{Escape}');
      expect(screen.queryByTestId('dialog-discard')).toBeNull();
      expect(screen.getByRole('textbox', { name: 'Name' })).toHaveValue('Older');
      expect(closed).not.toHaveBeenCalled();
    }
    await user.keyboard('{Escape}');
    await user.click(screen.getByTestId('dialog-discard-ok'));
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it('is nothing when it is back as it was, or only words to look for; Cancel says it already', async () => {
    const closed = vi.fn();
    const user = userEvent.setup();
    inApp(<Form onClose={closed} />);
    await user.type(screen.getByRole('searchbox'), 'build');
    await user.type(screen.getByRole('textbox', { name: 'Name' }), 'x{Backspace}');
    await user.keyboard('{Escape}');
    expect(closed).toHaveBeenCalledTimes(1);
    await user.type(screen.getByRole('textbox', { name: 'Name' }), 'er');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(closed).toHaveBeenCalledTimes(2);
  });

  it('is no default that arrives late, but a trimmed paste and a chosen folder, set by the app for somebody', async () => {
    const closed = vi.fn();
    const user = userEvent.setup();
    function Late() {
      const [host, setHost] = useState('');
      const [folder, setFolder] = useState('');
      const [token, setToken] = useState('');
      return (
        <Dialog title="Add" onClose={closed} footer={<Button variant="primary" onClick={() => setHost('localhost')}>Load</Button>}>
          <Field label="Host"><Input value={host} onChange={event => setHost(event.target.value)} /></Field>
          <Field label="Folder"><div><Input value={folder} onChange={event => setFolder(event.target.value)} /><Button onClick={() => setTimeout(() => setFolder('/work'), 0)}>Browse…</Button></div></Field>
          <Field label="Token"><Input value={token} onChange={event => setToken(event.target.value)} onPaste={event => { event.preventDefault(); setToken(event.clipboardData.getData('text').trim()); }} /></Field>
        </Dialog>
      );
    }
    const asks = async () => { pressBeside(); const asked = screen.queryByTestId('dialog-discard') !== null; if (asked) await user.click(screen.getByTestId('dialog-keep')); return asked; };
    let view = inApp(<Late />);
    await user.click(screen.getByRole('button', { name: 'Load' }));
    expect(screen.getByRole('textbox', { name: 'Host' })).toHaveValue('localhost');
    expect(await asks()).toBe(false);
    expect(closed).toHaveBeenCalledTimes(1);
    // Back to the default is back to nothing.
    await user.type(screen.getByRole('textbox', { name: 'Host' }), 'x');
    expect(await asks()).toBe(true);
    await user.type(screen.getByRole('textbox', { name: 'Host' }), '{Backspace}');
    expect(await asks()).toBe(false);
    expect(closed).toHaveBeenCalledTimes(2);
    closed.mockClear();
    view.unmount();
    view = inApp(<Late />);
    await user.click(screen.getByRole('button', { name: 'Browse…' }));
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Folder' })).toHaveValue('/work'));
    expect(await asks()).toBe(true);
    view.unmount();
    inApp(<Late />);
    await user.click(screen.getByRole('textbox', { name: 'Token' }));
    await user.paste(' secret\n');
    expect(screen.getByRole('textbox', { name: 'Token' })).toHaveValue('secret');
    expect(await asks()).toBe(true);
    expect(closed).not.toHaveBeenCalled();
  });

  it('is asked about on another step too, and not once it is taken out again', async () => {
    const closed = vi.fn();
    const user = userEvent.setup();
    function Steps() {
      const [step, setStep] = useState(1);
      const token = useRef('');
      return (
        <Dialog title={`Step ${step}`} onClose={closed} footer={<><Button onClick={() => setStep(1)}>Back</Button><Button variant="primary" onClick={() => setStep(2)}>Next</Button></>}>
          {/* Pasted by code, and the dialog hears of it from no render of its own. */}
          {step === 1 ? <Input key="one" aria-label="Token" defaultValue={token.current} onInput={event => { token.current = event.currentTarget.value; }}
                               onPaste={event => { event.preventDefault(); event.currentTarget.value = event.clipboardData.getData('text').trim(); token.current = event.currentTarget.value; }} />
            : <Input key="two" aria-label="Second" />}
        </Dialog>
      );
    }
    inApp(<Steps />);
    await user.click(screen.getByRole('textbox', { name: 'Token' }));
    await user.paste(' secret ');
    await user.click(screen.getByRole('button', { name: 'Next' }));
    await user.keyboard('{Escape}');
    await user.click(screen.getByTestId('dialog-keep'));
    expect(closed).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Back' }));
    expect(screen.getByRole('textbox', { name: 'Token' })).toHaveValue('secret');
    await user.clear(screen.getByRole('textbox', { name: 'Token' }));
    await user.click(screen.getByRole('button', { name: 'Next' }));
    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('dialog-discard')).toBeNull();
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it('is thrown away by no Enter: such a question opens on the other button', async () => {
    const user = userEvent.setup();
    inApp(<Toaster />);
    let answer: boolean | undefined;
    act(() => { void confirm({ message: 'Discard unsaved changes?', confirmLabel: 'Discard', cancelLabel: 'Keep editing', danger: true, losesText: true }).then(yes => { answer = yes; }); });
    expect(screen.getByRole('button', { name: 'Keep editing' })).toHaveFocus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(answer).toBe(false));
  });

  it('stays through a save that fails: locked while it runs, then why it failed, in the dialog', async () => {
    const closed = vi.fn();
    const user = userEvent.setup();
    let fail!: (reason: string) => void;
    function Saves() {
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState('');
      const save = async () => {
        setBusy(true); setError('');
        await new Promise<void>((_, no) => { fail = reason => no(new Error(reason)); }).catch((reason: Error) => setError(reason.message));
        setBusy(false);
      };
      return (
        <Dialog title="New" busy={busy} error={error} errorTestId="why" onClose={closed} onSubmit={() => void save()} footer={<><Button onClick={closed}>Cancel</Button><Button variant="primary" type="submit" busy={busy}>{busy ? 'Creating…' : 'Create'}</Button></>}>
          <Input aria-label="Name" />
        </Dialog>
      );
    }
    inApp(<Saves />);
    await user.type(screen.getByRole('textbox'), 'Releases{Enter}');
    expect(screen.getByRole('button', { name: 'Creating…' })).toHaveAttribute('aria-busy', 'true');
    for (const control of [...screen.getAllByRole('button'), screen.getByRole('textbox')]) expect(control).toBeDisabled();
    for (const leave of [() => user.keyboard('{Escape}'), async () => { pressBeside(); }]) {
      await leave();
      expect(closed).not.toHaveBeenCalled();
      expect(screen.queryByTestId('dialog-discard')).toBeNull();
    }
    await act(async () => { fail('The name is taken'); });
    expect(screen.getByRole('textbox')).toHaveValue('Releases');
    expect(screen.getByRole('textbox')).toHaveFocus();
    expect(screen.getByTestId('why')).toHaveTextContent('The name is taken');
    expect(screen.getByTestId('why')).toHaveAttribute('role', 'alert');
  });
});

describe('a form in it', () => {
  it('says what is wrong itself, under the field, and the field is tied to it', () => {
    inApp(
      <Dialog title="New" onClose={() => {}} onSubmit={() => {}} footer={footer()}>
        <Field label="Name" help="Up to 32 letters." error="It is taken"><Input /></Field>
      </Dialog>,
    );
    expect(document.querySelector('form')).toHaveProperty('noValidate', true);
    const field = screen.getByRole('textbox', { name: 'Name' });
    expect(field).toBeInvalid();
    expect(field).toHaveAccessibleDescription('It is taken Up to 32 letters.');
    expect(screen.getByRole('alert').querySelector('svg')).not.toBeNull();
  });
});

describe('its parts', () => {
  it('are where overlays.css looks for them: the error has its margins, also in a dialog without buttons', () => {
    inApp(
      <>
        <Dialog title="All of it" description="What it is about." error="Refused." onClose={() => {}} footer={<><span className="is-apart">Missing</span><Button>Cancel</Button></>}><Input aria-label="Name" /></Dialog>
        <DialogPanel size="sm" title="No buttons" description="Read only."><EmptyLine>Nothing here</EmptyLine></DialogPanel>
      </>,
    );
    const css = readFileSync('src/styles/overlays.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const selectors = [...css.matchAll(/(?:^|[{}])\s*([^{}@]+)\{/g)].map(([, one]) => one!.trim()).filter(one => /ui-dialog/.test(one)).map(one => one.replace(/\[data-cut[^\]]*\]/g, ''));
    expect(selectors.length).toBeGreaterThan(15);
    expect(selectors.filter(one => !document.querySelector(one))).toEqual([]);
  });
});
