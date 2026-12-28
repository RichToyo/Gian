/** Fields, selects, switches and boxes to tick (v0.8.5): names, words for a
 *  screen reader, and the keys of the select. */
import { useState } from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../src/i18n/index.js';
import { Checkbox, Field, Input, Radio, SearchInput, Select, Switch, type SelectOption } from '../src/ui/index.js';
import { choose, optionsOf } from './select.js';

const inApp = (node: React.ReactNode) => render(<LocaleProvider locale="en">{node}</LocaleProvider>);
const LANGUAGES: SelectOption[] = ['Dansk', 'Deutsch', 'English', 'Español', 'Français'].map(label => ({ value: label.slice(0, 2).toLowerCase(), label }));
function Choice({ options = LANGUAGES, start = 'en', onSend = () => {} }: { options?: SelectOption[]; start?: string; onSend?: () => void }) {
  const [value, setValue] = useState(start);
  return <form onSubmit={event => { event.preventDefault(); onSend(); }}><Field label="Language" help="Of the messages."><Select value={value} options={options} onValueChange={setValue} /></Field></form>;
}
const field = () => screen.getByRole('combobox', { name: 'Language' });

describe('the select', () => {
  it('has its label, its help and its value, and offers the others in the app’s menu', () => {
    inApp(<Choice />);
    expect(field()).toHaveAccessibleDescription('Of the messages.');
    expect(field()).toHaveTextContent('English');
    expect(optionsOf(field()).map(option => option.label)).toEqual(LANGUAGES.map(option => option.label));
    choose(field(), 'Français');
    expect(field()).toHaveTextContent('Français');
    expect(screen.queryByTestId('select-menu')).toBeNull();
  });

  it('goes to what starts with a letter without opening, the same letter again to the next', async () => {
    const user = userEvent.setup();
    inApp(<Choice />);
    field().focus();
    for (const expected of ['Dansk', 'Deutsch', 'Dansk']) { await user.keyboard('d'); expect(field()).toHaveTextContent(expected); }
    expect(screen.queryByTestId('select-menu')).toBeNull();
  });

  it('opens with Space and the arrows on its value, and Escape closes it without a choice', async () => {
    const user = userEvent.setup();
    inApp(<Choice />);
    for (const key of [' ', '{ArrowDown}', '{ArrowUp}']) {
      field().focus();
      await user.keyboard(key);
      expect(document.activeElement).toHaveAttribute('aria-activedescendant', screen.getByRole('option', { name: 'English' }).id);
      await user.keyboard('{ArrowDown}{Escape}');
      expect(screen.queryByTestId('select-menu')).toBeNull();
      expect(field()).toHaveTextContent('English');
      expect(field()).toHaveFocus();
    }
    await user.keyboard(' {ArrowDown}{Enter}');
    expect(field()).toHaveTextContent('Español');
  });

  it('in a form Enter is the form’s', async () => {
    const send = vi.fn();
    inApp(<Choice onSend={send} />);
    field().focus();
    await userEvent.keyboard('{Enter}');
    expect(send).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('select-menu')).toBeNull();
  });

  it('a long one has a field that looks for its options', async () => {
    const user = userEvent.setup();
    const models = Array.from({ length: 30 }, (_, index) => ({ value: `m${index}`, label: `Model ${index}` }));
    inApp(<Choice options={models} start="m0" />);
    await user.click(field());
    const menu = screen.getByTestId('select-menu');
    await user.type(within(menu).getByRole('textbox'), 'model 27');
    expect(within(menu).getAllByRole('option').map(option => option.textContent)).toEqual(['Model 27']);
    await user.keyboard('{Enter}');
    expect(field()).toHaveTextContent('Model 27');
  });

  it('a click on its label puts the focus on it and opens nothing', async () => {
    inApp(<Choice />);
    await userEvent.click(screen.getByText('Language'));
    expect(field()).toHaveFocus();
    expect(screen.queryByTestId('select-menu')).toBeNull();
  });
});

describe('the others', () => {
  it('a box to tick and one of several take a click on their words, and have their help as a description', async () => {
    const ticked = vi.fn();
    inApp(<><Checkbox help="They stay on this Mac." onCheckedChange={ticked}>Keep the files</Checkbox><Radio name="r">One</Radio><Radio name="r">Two</Radio></>);
    await userEvent.click(screen.getByText('Keep the files'));
    expect(ticked).toHaveBeenCalledWith(true);
    expect(screen.getByRole('checkbox', { name: 'Keep the files' })).toHaveAccessibleDescription('They stay on this Mac.');
    await userEvent.click(screen.getByText('Two'));
    expect(screen.getByRole('radio', { name: 'Two' })).toBeChecked();
  });

  it('a switch is one button with its state', async () => {
    const change = vi.fn();
    inApp(<Switch checked={false} label="Sounds" onCheckedChange={change} />);
    expect(screen.getByRole('switch', { name: 'Sounds' })).not.toBeChecked();
    await userEvent.click(screen.getByRole('switch'));
    expect(change).toHaveBeenCalledWith(true);
  });

  it('a field to look for something is emptied by its button, and keeps the focus', async () => {
    function Find() { const [words, setWords] = useState('build'); return <SearchInput placeholder="Find a skill" value={words} onValueChange={setWords} />; }
    inApp(<Find />);
    await userEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect(screen.getByRole('searchbox', { name: 'Find a skill' })).toHaveValue('');
    expect(screen.getByRole('searchbox')).toHaveFocus();
    expect(screen.queryByRole('button', { name: 'Clear' })).toBeNull();
  });

  it('Enter takes the first hit, once there are words; not that of an input method, nor one held down', () => {
    const first = vi.fn();
    const view = inApp(<SearchInput placeholder="Find a skill" value="" onValueChange={() => {}} onEnter={first} />);
    fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'Enter' });
    view.unmount();
    inApp(<SearchInput placeholder="Find a skill" value="build" onValueChange={() => {}} onEnter={first} />);
    for (const not of [{ isComposing: true }, { keyCode: 229 }, { repeat: true }]) fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'Enter', ...not });
    expect(first).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'Enter' });
    expect(first).toHaveBeenCalledTimes(1);
  });

  it('words of the control itself win over the field’s, and both descriptions are read', () => {
    inApp(<><p id="more">Only here.</p><Field label="Port" help="Free ones only."><Input aria-label="Port of the preview" aria-describedby="more" /></Field></>);
    expect(screen.getByRole('textbox', { name: 'Port of the preview' })).toHaveAccessibleDescription('Only here. Free ones only.');
  });
});
