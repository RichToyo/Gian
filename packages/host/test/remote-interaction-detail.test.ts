import assert from 'node:assert/strict';
import { test } from 'node:test';
import { remoteInteractionSchema } from '@gian/remote-protocol';
import type { ApprovalRecord } from '../src/approval/manager.js';
import { remoteDecisionAction, remoteInboxTitle } from '../src/remote/controller-hub.js';
import { projectRemoteInteraction, remoteActionId } from '../src/remote/projection.js';

const SESSION = '00000000-0000-4000-8000-000000000001';
const TURN = '00000000-0000-4000-8000-000000000002';

function record(overrides: Partial<ApprovalRecord> = {}): ApprovalRecord {
  return {
    id: 'form-1', sessionId: SESSION, turnId: TURN, status: 'pending', createdAt: 0,
    category: 'other', risk: 'low', description: 'System-only coverage for every protocol input control.',
    title: 'Mock form interaction',
    payload: {
      inputs: [
        { id: 'reason', type: 'text', label: 'Reason', required: true, placeholder: 'Why?' },
        { id: 'details', type: 'multiline_text', label: 'Details', required: false, description: 'Optional notes' },
        { id: 'confirmed', type: 'boolean', label: 'Confirmed', required: true },
      ],
      cancelInputOptionalActions: ['mock-cancel'],
    },
    nativeOptions: [
      { optionId: 'mock-submit', label: 'Submit mock response', kind: 'allow_once' },
      { optionId: 'mock-cancel', label: 'Cancel mock response', kind: 'reject_once' },
    ],
    ...overrides,
  } as ApprovalRecord;
}

test('a remote card keeps the Agent\'s title and every input type', () => {
  const card = projectRemoteInteraction(record(), '1');
  assert.equal(card.presentation.title, 'Mock form interaction');
  assert.deepEqual(card.presentation.inputs?.map(input => input.type), ['text', 'multiline_text', 'boolean']);
  assert.equal(remoteInteractionSchema.safeParse(card).success, true);

  // Records without an Agent title keep the older subject/category title.
  assert.equal(projectRemoteInteraction(record({ title: undefined, subject: 'src/mock.ts' }), '1').presentation.title, 'src/mock.ts');
  assert.equal(projectRemoteInteraction(record({ title: '  ', subject: undefined }), '1').presentation.title, 'other');
});

test('interaction detail is sent only when the peer negotiated it', () => {
  const plain = projectRemoteInteraction(record(), '1');
  assert.ok(plain.presentation.inputs?.every(input => !('required' in input) && !('placeholder' in input)));
  assert.ok(plain.presentation.actions.every(action => !('values_optional' in action) && !('intent' in action)));

  const detailed = projectRemoteInteraction(record(), '1', { detail: true });
  assert.equal(remoteInteractionSchema.safeParse(detailed).success, true);
  assert.deepEqual(detailed.presentation.inputs?.map(input => [input.required, input.placeholder ?? null, input.description ?? null]), [
    [true, 'Why?', null],
    [false, null, 'Optional notes'],
    [true, null, null],
  ]);
  assert.deepEqual(detailed.presentation.actions.map(action => [action.label, action.values_optional ?? false, action.intent ?? null]), [
    ['Submit mock response', false, 'approve'],
    ['Cancel mock response', true, 'reject'],
  ]);
});

test('an AskUserQuestion question is always required, and ambiguous Agent options get no intent', () => {
  const question = projectRemoteInteraction(record({
    category: 'question',
    payload: { questions: [{ question: 'Which?', multiSelect: false, options: [{ label: 'A' }, { label: 'B' }] }] },
    nativeOptions: undefined,
  }), '1', { detail: true });
  assert.deepEqual(question.presentation.inputs?.map(input => [input.type, input.required]), [['single_select', true]]);

  const ambiguous = projectRemoteInteraction(record({
    payload: {},
    nativeOptions: [
      { optionId: 'a', label: 'Allow A', kind: 'allow_once' },
      { optionId: 'b', label: 'Allow B', kind: 'allow_once' },
      { optionId: 'no', label: 'No', kind: 'reject_once' },
    ],
  }), '1', { detail: true });
  assert.deepEqual(ambiguous.presentation.actions.map(action => action.intent ?? null), [null, null, 'reject']);

  // Gian's own decisions carry their intent too.
  const gian = projectRemoteInteraction(record({ payload: { scopeOptions: ['once', 'session'] }, nativeOptions: undefined, category: 'command' }), '1', { detail: true });
  assert.deepEqual(gian.presentation.actions.map(action => [action.label, action.intent ?? null]), [
    ['Allow once', 'approve'], ['Allow for this session', null], ['Decline', 'reject'],
  ]);
});

test('a plain Inbox decision maps to the Host\'s own action or the single action with that intent', () => {
  const native = projectRemoteInteraction(record(), '1', { detail: true });
  assert.equal(remoteDecisionAction(native, 'allow_once'), native.presentation.actions[0]!.id);
  assert.equal(remoteDecisionAction(native, 'decline'), native.presentation.actions[1]!.id);
  assert.equal(remoteDecisionAction(native, 'allow_session'), undefined);
  // An older Host sends no intent: only the card can choose.
  assert.equal(remoteDecisionAction(projectRemoteInteraction(record(), '1'), 'allow_once'), undefined);

  const gian = projectRemoteInteraction(record({ payload: {}, nativeOptions: undefined, category: 'command' }), '1');
  assert.equal(remoteDecisionAction(gian, 'allow_once'), remoteActionId(gian.id, 'allow_once'));
});

test('the Inbox row uses the Agent\'s title, and the description when an older Host sent only a category', () => {
  const card = projectRemoteInteraction(record(), '1');
  assert.equal(remoteInboxTitle(card), 'Mock form interaction');
  const older = { ...card, presentation: { ...card.presentation, title: 'question' } };
  assert.equal(remoteInboxTitle(older), card.presentation.description);
  const withSubject = { ...card, presentation: { ...card.presentation, title: 'src/mock.ts', subject: 'src/mock.ts' } };
  assert.equal(remoteInboxTitle(withSubject), 'src/mock.ts');
});
