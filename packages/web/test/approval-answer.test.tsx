/**
 * Every button of a request sends the answer it shows. BUTTONS is what the
 * nine connectors ask with; the Host's own lists are read from its source, so
 * the page and the Host can't come to read a button differently unseen.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { act, render, renderHook, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { approvalAnswer, type ApprovalAnswer } from '@gian/chat-ui';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useApprovalChoice } from '../src/controllers/approval-choice.js';
import { __resetPendingApprovals, upsertPendingApproval } from '../src/controllers/pending-approvals.js';
import { refusedAnswer } from '../src/operations/approval.js';
import { registry } from '../src/operations/registry.js';
import { OperationDispatcherProvider, OperationStoreProvider } from '../src/operations/use-operations.js';
import { createOperationStore } from '../src/operations/store.js';
import type { OperationDispatcher } from '../src/operations/dispatcher.js';
import { applyEnvelope } from '../src/transcript/apply.js';
import { ApprovalCard } from '../src/transcript/items.js';
import type { ApprovalItem } from '../src/types.js';

type Style = 'primary' | 'secondary' | 'danger';
/** id, label, style, the kind that comes with it, what goes to the Host ('-': the id alone), what its line says afterwards. */
type Row = [id: string, label: string, style: Style, kind: string | undefined, sent: ApprovalAnswer | '-', line: ApprovalItem['status']];

const BUTTONS: Record<string, Row[]> = {
  'Claude Code, a tool': [
    ['allow_once', 'Allow once', 'primary', undefined, 'allow_once', 'approved-once'],
    ['allow_session', 'Allow for this session', 'secondary', undefined, 'allow_session', 'approved-session'],
    ['reject_once', 'Reject', 'danger', undefined, 'decline', 'declined'],
  ],
  'Claude Code, a question': [
    ['allow_once', 'Submit', 'primary', undefined, 'allow_once', 'approved-once'],
    ['reject_once', 'Cancel', 'danger', undefined, 'decline', 'declined'],
  ],
  'Codex, a command or a file': [
    ['accept', 'Approve', 'primary', undefined, 'allow_once', 'resolved'],
    ['acceptForSession', 'Approve for session', 'secondary', undefined, 'allow_session', 'approved-session'],
    ['decline', 'Decline', 'danger', undefined, 'decline', 'declined'],
  ],
  'Codex, permissions': [
    ['grantForTurn', 'Allow for turn', 'primary', undefined, 'allow_once', 'resolved'],
    ['grantForSession', 'Allow for session', 'secondary', undefined, 'allow_session', 'approved-session'],
    ['deny', 'Deny', 'danger', undefined, 'decline', 'declined'],
  ],
  'Codex, a connector': [
    ['accept', 'Allow', 'primary', undefined, 'allow_once', 'resolved'],
    ['acceptForSession', 'Allow for session', 'secondary', undefined, 'allow_session', 'approved-session'],
    ['decline', 'Decline', 'danger', undefined, 'decline', 'declined'],
  ],
  'Codex, a question': [
    ['submit', 'Submit', 'primary', undefined, '-', 'resolved'],
    ['cancel', 'Cancel', 'danger', undefined, 'decline', 'declined'],
  ],
  'Antigravity, a command': [
    ['allow_1', 'Allow once', 'primary', 'allow_once', 'allow_once', 'approved-once'],
    ['reject_1', 'Reject', 'danger', 'reject_once', 'decline', 'declined'],
  ],
  'Antigravity, a tool in a side chat': [
    ['allow', 'Allow once', 'primary', 'allow_once', 'allow_once', 'approved-once'],
    ['deny', 'Deny', 'danger', 'reject_once', 'decline', 'declined'],
  ],
  'Kimi Code, a tool': [
    ['approved', 'Approve', 'primary', undefined, 'allow_once', 'resolved'],
    ['rejected', 'Reject', 'danger', undefined, 'decline', 'declined'],
  ],
  'Kimi Code, a tool with Gian tools on': [
    ['approve_once', 'Approve once', 'primary', undefined, 'allow_once', 'resolved'],
    ['approve_always', 'Approve for this session', 'primary', undefined, 'allow_session', 'resolved'],
    ['reject', 'Reject', 'danger', undefined, 'decline', 'declined'],
  ],
  'Kimi Code, a question': [
    ['accept', 'Submit', 'primary', undefined, 'allow_once', 'resolved'],
    ['decline', 'Dismiss', 'danger', undefined, 'decline', 'declined'],
  ],
  'Grok Build, a tool': [
    ['allow_once', 'Allow once', 'primary', undefined, 'allow_once', 'approved-once'],
    ['allow_always', 'Always allow', 'primary', undefined, 'allow_session', 'approved-session'],
    ['reject_once', 'Reject', 'danger', undefined, 'decline', 'declined'],
  ],
  // Ids over 64 characters: the connector of Kimi and Grok gives them these.
  'Grok Build and Kimi Code, ids that are too long': [
    ['opt-1', 'Allow once', 'primary', undefined, '-', 'resolved'],
    ['opt-2', 'Reject', 'danger', undefined, 'decline', 'declined'],
  ],
  'Grok Build, a plan': [
    ['approve', 'Approve plan', 'primary', undefined, 'allow_once', 'resolved'],
    ['cancel', 'Cancel', 'danger', undefined, 'decline', 'declined'],
  ],
  'Grok Build, a question': [
    ['submit', 'Submit', 'primary', undefined, '-', 'resolved'],
    ['chat_about_this', 'Chat about this', 'secondary', undefined, '-', 'resolved'],
    ['skip_interview', 'Skip interview', 'secondary', undefined, '-', 'resolved'],
    ['cancel', 'Cancel', 'danger', undefined, 'decline', 'declined'],
  ],
  'Grok Build, a form': [
    ['submit', 'Submit', 'primary', undefined, '-', 'resolved'],
    ['decline', 'Decline', 'danger', undefined, 'decline', 'declined'],
    ['cancel', 'Cancel', 'danger', undefined, 'decline', 'declined'],
  ],
  'DeepSeek Harness, a tool': [
    ['allow-once', 'Allow once', 'primary', undefined, 'allow_once', 'resolved'],
    ['reject', 'Reject', 'danger', undefined, 'decline', 'declined'],
  ],
  'DeepSeek Harness, a question': [
    ['submit', 'Submit', 'primary', undefined, '-', 'resolved'],
    ['cancel', 'Dismiss', 'secondary', undefined, 'decline', 'declined'],
  ],
  'ZCode, a tool': [
    ['allow_once', 'Allow once', 'primary', undefined, 'allow_once', 'approved-once'],
    ['allow_project', 'Always allow in this project', 'secondary', undefined, 'allow_once', 'resolved'],
    ['deny', 'Deny', 'danger', undefined, 'decline', 'declined'],
  ],
  'ZCode, a plan': [
    ['approve', 'Approve plan', 'primary', undefined, 'allow_once', 'resolved'],
    ['feedback', 'Request changes', 'secondary', undefined, '-', 'resolved'],
    ['decline', 'Decline', 'danger', undefined, 'decline', 'declined'],
  ],
  'ZCode, a question': [
    ['accept', 'Submit', 'primary', undefined, 'allow_once', 'resolved'],
    ['decline', 'Decline', 'danger', undefined, 'decline', 'declined'],
  ],
  // Here the lasting yes is the red one, and the no isn't: the kind decides.
  'MiniMax Code, a tool': [
    ['allow-once', 'Allow once', 'primary', 'allow_once', 'allow_once', 'approved-once'],
    ['deny', 'Deny', 'secondary', 'reject_once', 'decline', 'declined'],
    ['allow-always', 'Always allow', 'danger', 'allow_always', 'allow_session', 'approved-session'],
  ],
  'MiniMax Code, a form': [
    ['accept', 'Submit', 'primary', undefined, 'allow_once', 'resolved'],
    ['decline', 'Decline', 'secondary', undefined, 'decline', 'declined'],
  ],
  'Pi, a question': [
    ['submit', 'Submit', 'primary', undefined, '-', 'resolved'],
    ['cancel', 'Cancel', 'secondary', undefined, 'decline', 'declined'],
  ],
  'Pi, yes or no': [
    ['confirm', 'Confirm', 'primary', undefined, '-', 'resolved'],
    ['decline', 'Decline', 'secondary', undefined, 'decline', 'declined'],
    ['cancel', 'Cancel', 'secondary', undefined, 'decline', 'declined'],
  ],
};
const EACH = Object.entries(BUTTONS).flatMap(([request, rows]) => rows.map(row => [request, row[1], row, rows] as const));

const envelope = (event: string, ts: number, data: Record<string, unknown>) =>
  ({ session_id: 's', turn: 1, call_id: 'ap', event, ts, data: {}, display: { type: event, data: { approvalId: 'ap', ...data } } }) as Parameters<typeof applyEnvelope>[1];
/** The request as the Host sends it: without a kind from the agent it repeats the id. */
const asked = (rows: Row[]): ApprovalItem => applyEnvelope([], envelope('interaction.approval', 1, {
  category: 'other', risk: 'low', title: 'Run it?', scopeOptions: ['once'], interactionKind: 'permission',
  nativeOptions: rows.map(([optionId, label, , kind]) => ({ optionId, label, kind: kind ?? optionId })),
  actions: rows.map(([id, label, style]) => ({ id, label, style })),
}), 'codex')[0] as ApprovalItem;

afterEach(() => __resetPendingApprovals());

describe('a button sends the answer it shows', () => {
  it.each(EACH)('%s: %s', async (_request, label, [id, , , , sent, line], rows) => {
    const onApprove = vi.fn();
    const item = asked(rows);
    render(<ApprovalCard item={item} onApprove={onApprove} />);
    await userEvent.setup().click(screen.getByRole('button', { name: label }));
    const decision = sent === '-' ? undefined : sent;
    expect(onApprove).toHaveBeenCalledTimes(1);
    expect(onApprove).toHaveBeenCalledWith('ap', decision, undefined, { category: 'other', nativeOptionId: id });

    // On the wire a button nobody can read goes out as its id, with no decision at all.
    const message = registry.get('approval.resolve')!.buildMessage!({ sessionId: 's', approvalId: 'ap', decision, nativeOptionId: id } as never, { runId: 'r' } as never);
    expect(message).toEqual({ type: 'approval:resolve', session_id: 's', approval_id: 'ap', native_option_id: id, ...(decision ? { decision } : {}) });

    // The Host books an id it doesn't know as `allow_once`: the line must not take that for a yes.
    const after = applyEnvelope([item], envelope('interaction.resolved', 2, { decision: 'allow_once', auto: false, nativeOptionId: id }), 'codex');
    expect((after[0] as ApprovalItem).status).toBe(line);
  });
});

describe('the order of the rule', () => {
  it.each([
    ['the kind before the id and the style', { id: 'reject', kind: 'allow_always', style: 'danger' }, 'allow_session'],
    ['the kind before an id that says yes', { id: 'allow_once', kind: 'reject_always', style: 'primary' }, 'decline'],
    ['the other kind of no, too', { id: 'allow_once', kind: 'reject_once', style: 'primary' }, 'decline'],
    ['the id before the style', { id: 'deny', kind: 'deny', style: 'primary' }, 'decline'],
    ['an id that allows before the style', { id: 'approve_all', style: 'danger' }, 'allow_once'],
    ['the style for an id nobody knows', { id: 'opt-7', style: 'danger' }, 'decline'],
    ['capitals don’t matter', { id: 'Deny', kind: 'Deny', style: 'secondary' }, 'decline'],
  ] as const)('%s', (_name, button, answer) => {
    expect(approvalAnswer(button)).toBe(answer);
  });

  it.each(['no', 'never', 'stop', 'block', 'not_now', 'disallow', 'dont_allow', 'refuse', 'always_deny', 'session_no', 'constructor', ''])(
    'an unknown button is never a yes: %s', id => {
      for (const style of ['primary', 'secondary', undefined]) expect(approvalAnswer({ id, kind: id, style })).toBeUndefined();
      expect(approvalAnswer({ id, kind: id, style: 'danger' })).toBe('decline');
    });
});

/** The Host's own source, the package that checks an answer against its button. */
const SESSION = '../host-go/internal/session';
const host = readdirSync(SESSION).filter(file => file.endsWith('.go') && !file.endsWith('_test.go')).map(file => readFileSync(`${SESSION}/${file}`, 'utf8')).join('\n');
/** A function's body in it, without its comments. */
function hostRule(name: string): string {
  const start = host.indexOf(`func ${name}(`);
  expect(start, `${name} is gone from the Host: read what replaced it, then this test`).toBeGreaterThan(0);
  return host.slice(start, host.indexOf('\n}\n', start)).replace(/\/\/.*$/gm, '');
}
const words = (body: string, pattern: RegExp) => [...body.matchAll(pattern)].map(match => match[1]!);

/** How the Host looks for a word: in the kind, as an id, as an id's beginning, somewhere in an id that says yes, in the style. */
const LOOKS = {
  kind: /^k(?:ind)? == "([^"]+)"$/,
  id: /^id == "([^"]+)"$/,
  begins: /^strings\.HasPrefix\(id, "([^"]+)"\)$/,
  contains: /^strings\.Contains\(id, "([^"]+)"\)$/,
  style: /^opt\.Style == "([^"]+)"$/,
};
interface HostWord { look: keyof typeof LOOKS; word: string; answer: string }

/**
 * What the Host has to know. A word that is gone there has to go here and in
 * approval-answer.ts too. New ones needn't be written down: they are read, and
 * asked of the page.
 */
const KNOWN: Record<string, string[]> = {
  decisionForACPKind: ['kind allow_once: allow_once', 'kind allow_always: allow_session', 'kind reject_once: decline', 'kind reject_always: decline'],
  // The Host before #229.
  isAllowOption: ['kind allow_once: yes', 'kind allow_always: yes', 'begins allow: yes', 'begins accept: yes', 'begins approve: yes', 'begins grant: yes'],
  isRejectOption: ['kind reject_once: decline', 'kind reject_always: decline', 'id decline: decline', 'id deny: decline', 'id cancel: decline', 'begins reject: decline'],
  // The Host since #229.
  NativeOptionDecision: [
    'kind allow_session: allow_session', 'kind acceptForSession: allow_session', 'kind grantForSession: allow_session',
    'id decline: decline', 'id deny: decline', 'id cancel: decline', 'id cancelled: decline', 'id dismiss: decline', 'id keep_planning: decline', 'begins reject: decline',
    'begins allow: allow_once', 'begins accept: allow_once', 'begins approve: allow_once', 'begins grant: allow_once', 'contains always: allow_session', 'contains session: allow_session',
    'style danger: decline',
  ],
};

/**
 * Every word a function of the Host looks for, with the answer it gives then:
 * `if a || b { return "x" }` and `case "a", "b": return "x"`, the innermost
 * first, so that what is around it can be read next. `yes`: what true means in
 * a function that only says true or false. A word it can't read fails the test.
 */
function hostWords(name: string, yes?: string): HostWord[] {
  const found: HostWord[] = [];
  let rest = hostRule(name).replaceAll('""', '');
  if (yes) rest = rest.replace(/\breturn ([^]+)$/, `if $1 { return "${yes}" }`);
  for (let at; (at = /\b(?:if ([^{};]+)\{|case ([^:{}]+):)\s*return "(\w+)"(?:\s*\})?/.exec(rest));) {
    const [all, condition, list, answer] = at;
    const subject = words(rest.slice(0, at.index), /\bswitch (\w+) \{/g).at(-1);
    for (const part of condition?.split('||') ?? list!.split(',').map(word => `${subject} == ${word.trim()}`)) {
      const [look, word] = Object.entries(LOOKS).map(([key, pattern]) => [key, pattern.exec(part.trim())?.[1]] as const).find(([, match]) => match) ?? [];
      expect(word, `${name} looks for a word in a way this test can't read: ${part.trim()}`).toBeTruthy();
      found.push({ look: look as HostWord['look'], word: word!, answer: answer! });
    }
    rest = rest.slice(0, at.index) + rest.slice(at.index + all.length);
  }
  expect(rest.match(/["`][^"`]*["`]/g) ?? [], `words in ${name} that this test can't read`).toEqual([]);
  const says = found.map(({ look, word, answer }) => `${look} ${word}: ${answer}`);
  expect(KNOWN[name]!.filter(known => !says.includes(known)), `${name} doesn't say this any more`).toEqual([]);
  return found;
}

/** The kinds, and then the rule for everything else: one function since #229, two before. */
const hostSays = (): HostWord[] => [...hostWords('decisionForACPKind'), ...(host.includes('func NativeOptionDecision(')
  ? hostWords('NativeOptionDecision') : [...hostWords('isRejectOption', 'decline'), ...hostWords('isAllowOption', 'yes')])];

/** The page has to give the Host's answer for a word, wherever it stands and whatever the button looks like. */
function sameOnThePage({ look, word, answer }: HostWord, all: HostWord[]) {
  const spelled = look === 'begins' ? [word, `${word}_7`] : look === 'contains' ? all.filter(one => one.look === 'begins' && one.answer !== 'decline').map(one => `${one.word}_${word}`) : [word];
  expect(spelled.length).toBeGreaterThan(0);
  const buttons = look === 'style' ? [{ id: 'opt-7', style: word }]
    : spelled.flatMap(id => [...(look === 'kind' ? [] : [{ id }, { id, kind: id }]), ...(look === 'kind' || answer === 'decline' ? [{ id: 'opt-7', kind: id }] : [])])
      .flatMap(button => ['primary', 'secondary', 'danger'].map(style => ({ ...button, style })));
  // Before #229 the Host's yes for a kind didn't say for how long; the kinds say it themselves.
  const expected = answer !== 'yes' ? answer : look === 'kind' ? expect.stringMatching(/^allow_/) : 'allow_once';
  for (const button of buttons) expect(approvalAnswer(button), JSON.stringify(button)).toEqual(expected);
}

/** The one word of the Host's that the page never reads from a button: see the plan card below. */
const PLAN_ONLY = 'keep_planning';

describe('the page reads a button as the Host does', () => {
  it('every word the Host calls a no', () => {
    const all = hostSays(), no = all.filter(({ answer }) => answer === 'decline');
    for (const word of no) if (word.word !== PLAN_ONLY) sameOnThePage(word, all);
  });

  it('every word the Host calls a yes', () => {
    const all = hostSays(), yes = all.filter(({ answer }) => answer !== 'decline');
    for (const word of yes) sameOnThePage(word, all);
  });

  it('every word of either Host, whichever is here', () => {
    const all = Object.values(KNOWN).flat().map(known => /^(\w+) (\w+): (\w+)$/.exec(known)!).map(([, look, word, answer]) => ({ look, word, answer }) as HostWord);
    for (const word of all) if (word.word !== PLAN_ONLY) sameOnThePage(word, all);
  });

  it('every id the Host calls a yes for the session', () => {
    const ids = words(hostRule('effectiveOptionKind'), /id == "([^"]+)"/g);
    expect(ids).toEqual(expect.arrayContaining(['allow_session', 'acceptForSession', 'grantForSession']));
    for (const id of ids) expect(approvalAnswer({ id, kind: id, style: 'secondary' }), id).toBe('allow_session');
  });

  it('“keep planning” is the plan card’s own answer, never read from a button', async () => {
    const onApprove = vi.fn();
    const plan = applyEnvelope([], envelope('interaction.approval', 1, {
      category: 'exit_plan_mode', risk: 'low', title: 'The plan', scopeOptions: ['once'], planActions: ['accept_with_auto', 'accept_with_ask', PLAN_ONLY],
    }), 'claude')[0] as ApprovalItem;
    render(<ApprovalCard item={plan} onApprove={onApprove} />);
    await userEvent.setup().click(screen.getByRole('button', { name: 'No, keep planning' }));
    expect(onApprove.mock.calls).toEqual([['ap', PLAN_ONLY]]);
    expect((applyEnvelope([plan], envelope('interaction.resolved', 2, { decision: 'allow_once', auto: false, nativeOptionId: PLAN_ONLY }), 'claude')[0] as ApprovalItem).status).toBe('declined');
    // No connector sends a button by that name; a new one would have to be in BUTTONS.
    expect(Object.values(BUTTONS).flat().map(([id]) => id)).not.toContain(PLAN_ONLY);
  });

  it('knows every button the connectors’ source writes down', () => {
    const root = '../proxies-go/internal', known = new Set(Object.values(BUTTONS).flat().map(([id, label, style]) => `${id} | ${label} | ${style}`)), found: string[] = [];
    for (const file of readdirSync(root, { recursive: true, encoding: 'utf8' })) {
      if (!file.endsWith('.go') || file.endsWith('_test.go')) continue;
      for (const [, id, label, style] of readFileSync(`${root}/${file}`, 'utf8').matchAll(/(?:ID|"id"): *"([^"]+)", *(?:Label|"label"): *"([^"]+)", *(?:Style|"style"): *"([^"]+)"/g)) found.push(`${id} | ${label} | ${style}`);
    }
    expect(found.length).toBeGreaterThan(30);
    expect([...new Set(found)].filter(button => !known.has(button)), 'new buttons: say in BUTTONS what they send').toEqual([]);
  });
});

describe('Allow and Deny without the card (the Bots list and Tasks)', () => {
  it.each([
    [[{ optionId: 'allow_1', kind: 'allow_once' }, { optionId: 'reject_1', kind: 'reject_once' }], 'allow_1', 'reject_1'],
    [[{ optionId: 'approved', kind: 'approved' }, { optionId: 'rejected', kind: 'rejected' }], 'approved', 'rejected'],
    [[{ optionId: 'allow-once', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }], 'allow-once', 'deny'],
    [[], undefined, undefined],
  ])('%j', (options, yes, no) => {
    const dispatch = vi.fn();
    act(() => upsertPendingApproval({ id: 'ap', session_id: 's', category: 'other', status: 'pending', native_options: options.map(option => ({ ...option, label: option.optionId })) } as never));
    const { result } = renderHook(() => useApprovalChoice('s'), { wrapper: ({ children }) => (
      <OperationStoreProvider store={createOperationStore()}><OperationDispatcherProvider dispatcher={{ dispatch } as unknown as OperationDispatcher}>{children}</OperationDispatcherProvider></OperationStoreProvider>
    ) });
    result.current.decide!.allow();
    result.current.decide!.deny();
    const sent = (decision: string, id: string | undefined) => ['approval.resolve', { sessionId: 's', approvalId: 'ap', decision, ...(id ? { nativeOptionId: id } : {}) }];
    expect(dispatch.mock.calls).toEqual([sent('allow_once', yes), sent('decline', no)]);
  });
});

describe('an answer the Host doesn’t take', () => {
  it.each(['INVALID_ARGUMENT', 'CONFLICT', 'INTERACTION_ALREADY_RESOLVED', 'INTERNAL_ERROR'])('is told in words: %s', code => {
    const { title, message } = refusedAnswer(code);
    expect(`${title} ${message}`).not.toMatch(/[A-Z]{3,}_|invalid|argument|decision|option|undefined/);
    expect(title).toBe(code === 'INTERACTION_ALREADY_RESOLVED' ? 'Already answered' : 'Your answer didn’t go through');
  });
});
