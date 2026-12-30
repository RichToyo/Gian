/**
 * The header of Agents, Automations, Connectors and Slack Bridge where it is
 * narrow (v0.8.5): the name stays readable, words give way before it. jsdom has
 * no layout, so this reads the sheets; the pictures at 390 measure the name.
 */
import { readFileSync } from 'node:fs';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { LocaleProvider } from '../src/i18n/index.js';
import { Status } from '../src/ui/index.js';

const css = (name: string) => readFileSync(`src/styles/${name}.css`, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
/** What the sheets say for a header this wide, selector by selector. */
const at = (width: number) => ['content-head', 'status', 'controls'].flatMap(name =>
  [...css(name).matchAll(/@container content-head \(max-width: (\d+)px\) \{((?:[^{}]*\{[^{}]*\})*)\s*\}/g)]
    .filter(([, max]) => width <= Number(max))
    .flatMap(([, , inner]) => [...inner!.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selector, body]) => `${selector!.trim()} {${body!.trim()}}`)));

describe('a header without room', () => {
  it('leaves out the words of a button first, then that of the state', () => {
    const button = expect.stringMatching(/^\.page-entry \.content-head-actions > \.ui-btn:has.*font-size: 0/), state = expect.stringMatching(/^\.ui-chip\[data-state\].*font-size: 0/);
    expect(at(400)).not.toContainEqual(button);
    expect(at(360)).toContainEqual(button);
    expect(at(360)).not.toContainEqual(state);
    expect(at(320)).toContainEqual(state);
  });

  it('next to nothing: the name has the place of its picture; after a way back also that of its arrow and of what its menu has too', () => {
    expect(at(210)).not.toContainEqual(expect.stringContaining('.content-head-mark'));
    const rules = at(200);
    expect(rules).toContain('.page-entry .content-head-mark {display: none;}');
    expect(rules).toContain('.page-entry .content-head-name {margin-left: -14px;}');
    expect(rules).toContainEqual(expect.stringMatching(/\.ui-ibtn ~ \.content-head-name \.content-head-title > svg.*> \.is-in-menu \{display: none;\}$/));
  });

  it('a header gives way in its own order: "Open in Bot" and "Back to …" are their signs before "Needs you" is its count', () => {
    expect(at(721)).not.toContainEqual(expect.stringContaining('.content-head-back'));
    expect(at(720)).toContainEqual('.content-head-back {max-width: 160px;}');
    expect(at(481)).not.toContainEqual(expect.stringContaining('.content-head-open'));
    expect(at(480)).toContainEqual(':is(.content-head-open, .content-head-back) > span:last-child {display: none;}');
    expect(at(480)).not.toContainEqual(expect.stringContaining('.content-head-needs'));
    expect(at(200).filter(rule => !rule.startsWith('.page-entry') && !/\.ui-chip/.test(rule)).sort()).toEqual([
      '.content-head .bot8-state {display: none;}', '.content-head-actions .cv-members-stack {display: none;}', '.cv-workers-go ~ .cv-head-more {display: none;}', '.content-head-needs > span:first-child {display: none;}',
      '.content-head-needs {padding: 0 5px;}', '.content-head-back {max-width: 160px;}', ':is(.content-head-open, .content-head-back) > span:last-child {display: none;}', ':is(.content-head-open, .content-head-back) {flex: none; width: var(--icon-button); padding: 0;}', '.content-head-switch > span {display: none;}', ':is(.bot8-kind, .content-head-about) {display: none;}',
    ].sort());
  });

  it('what is left out is still in the tooltip and for a screen reader', () => {
    render(<LocaleProvider locale="en"><Status state="paused" as="chip" data-testid="state">Paused</Status></LocaleProvider>);
    expect(screen.getByTestId('state')).toHaveTextContent('Paused');
    expect(screen.getByTestId('state')).toHaveAttribute('data-tip-cut');
  });
});
