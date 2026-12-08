import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import {
  EXECUTION_REASONING_TEXT_BYTES, acceptRemoteHello, assertFrameClassMatchesInner, createRemoteHello, generateCanonicalId,
  parseRemoteControlMessage, executionHistoryEntrySchema, executionReasoningSchema, executionSyncResultSchema,
  remoteInteractionSchema, validateRemoteHelloReply,
} from '../src/index.js';

test('business hello is bound to the authenticated device, connection and generation', () => {
  const identity = { deviceId: generateCanonicalId(), connectionId: generateCanonicalId(), hostGeneration: generateCanonicalId(), hostVersion: 'test-host' };
  const offer = createRemoteHello(identity.deviceId, 'test-web');
  const reply = acceptRemoteHello(offer, identity, 123);
  assert.equal(reply.negotiated_minor_version, 3);
  assert.ok(reply.negotiated_capabilities.includes('wire.transcript_page'));
  assert.ok(reply.negotiated_capabilities.includes('wire.host_locale'));
  assert.ok(reply.negotiated_capabilities.includes('wire.conversation_translation'));
  assert.deepEqual(validateRemoteHelloReply(reply, offer, identity.connectionId, identity.hostGeneration), reply);
  assert.throws(() => acceptRemoteHello({ ...offer, device_id: generateCanonicalId() }, identity), /authenticated route/);
  assert.throws(() => validateRemoteHelloReply(reply, offer, generateCanonicalId(), identity.hostGeneration), /authenticated connection/);
  assert.throws(() => validateRemoteHelloReply(reply, offer, identity.connectionId, generateCanonicalId()), /authenticated connection/);
});

test('unsupported versions reject and feature negotiation never invents a capability', () => {
  const identity = { deviceId: generateCanonicalId(), connectionId: generateCanonicalId(), hostGeneration: generateCanonicalId(), hostVersion: 'test-host' };
  const offer = { ...createRemoteHello(identity.deviceId, 'test-web'), capabilities: ['wire.snapshot_parts', 'wire.future'] };
  const reply = acceptRemoteHello(offer, identity);
  assert.deepEqual(reply.negotiated_capabilities, ['wire.snapshot_parts']);
  assert.throws(() => acceptRemoteHello({ ...offer, min_minor_version: 9, max_minor_version: 9 }, identity), /do not overlap/);
  assert.throws(() => validateRemoteHelloReply({ ...reply, negotiated_minor_version: 9 }, offer, identity.connectionId, identity.hostGeneration), /offered protocol/);
  assert.throws(() => validateRemoteHelloReply({ ...reply, negotiated_capabilities: ['wire.content_resume'] }, offer, identity.connectionId, identity.hostGeneration), /offered protocol/);
});

test('a minor-1 client without wire.host_locale negotiates minor 1 and no locale feature', () => {
  const identity = { deviceId: generateCanonicalId(), connectionId: generateCanonicalId(), hostGeneration: generateCanonicalId(), hostVersion: 'test-host' };
  const offer = {
    ...createRemoteHello(identity.deviceId, 'test-web'),
    min_minor_version: 1,
    max_minor_version: 1,
    capabilities: ['wire.snapshot_parts', 'wire.content_resume', 'wire.transcript_page', 'wire.execution_v1'],
  };
  const reply = acceptRemoteHello(offer, identity);
  assert.equal(reply.negotiated_minor_version, 1);
  assert.ok(!reply.negotiated_capabilities.includes('wire.host_locale'));
});

test('a minor-2 client without wire.conversation_translation keeps its features and never sees translation', () => {
  const identity = { deviceId: generateCanonicalId(), connectionId: generateCanonicalId(), hostGeneration: generateCanonicalId(), hostVersion: 'test-host' };
  const offer = {
    ...createRemoteHello(identity.deviceId, 'test-web'),
    min_minor_version: 1,
    max_minor_version: 2,
    capabilities: ['wire.snapshot_parts', 'wire.content_resume', 'wire.transcript_page', 'wire.execution_v1', 'wire.host_locale'],
  };
  const reply = acceptRemoteHello(offer, identity);
  assert.equal(reply.negotiated_minor_version, 2);
  assert.ok(reply.negotiated_capabilities.includes('wire.host_locale'));
  assert.ok(!reply.negotiated_capabilities.includes('wire.conversation_translation'));
});

test('execution hints need an explicit controller opt-in on both peers', () => {
  const identity = { deviceId: generateCanonicalId(), connectionId: generateCanonicalId(), hostGeneration: generateCanonicalId(), hostVersion: 'test-host' };
  const remoteWeb = createRemoteHello(identity.deviceId, 'remote-web');
  assert.equal(remoteWeb.capabilities.includes('wire.execution_hints_v1'), false, 'the default hello never asks for hints');
  assert.equal(createRemoteHello(identity.deviceId, 'native', { sessionDirectoryV1: true }).capabilities
    .includes('wire.execution_hints_v1'), false);
  assert.equal(acceptRemoteHello(remoteWeb, identity).negotiated_capabilities.includes('wire.execution_hints_v1'), false);
  const controller = createRemoteHello(identity.deviceId, 'gian-native', { executionHintsV1: true });
  assert.equal(controller.capabilities.includes('wire.session_directory_v1'), false, 'opting in to one feature opts in to no other');
  const reply = acceptRemoteHello(controller, identity);
  assert.ok(reply.negotiated_capabilities.includes('wire.execution_hints_v1'));
  assert.deepEqual(validateRemoteHelloReply(reply, controller, identity.connectionId, identity.hostGeneration), reply);
  // A Host that predates the feature answers without it; the offer stays valid.
  const older = { ...reply, negotiated_capabilities: reply.negotiated_capabilities.filter(feature => feature !== 'wire.execution_hints_v1') };
  assert.deepEqual(validateRemoteHelloReply(older, controller, identity.connectionId, identity.hostGeneration), older);
  // A Host never grants hints a client did not offer.
  assert.throws(() => validateRemoteHelloReply(reply, remoteWeb, identity.connectionId, identity.hostGeneration), /offered protocol/);
});

test('an execution hint is a closed, content-free, live-only control frame', () => {
  const hint = { type: 'execution.changed', version: 1, host_generation: generateCanonicalId(), session_id: generateCanonicalId(), sequence: 7 };
  assert.deepEqual(parseRemoteControlMessage(hint), hint);
  assert.doesNotThrow(() => assertFrameClassMatchesInner('control', 'execution.changed'));
  assert.throws(() => assertFrameClassMatchesInner('content', 'execution.changed'));
  for (const extra of [{ event_sequence: 4 }, { text: 'conversation text' }, { interaction_id: generateCanonicalId() }]) {
    assert.throws(() => parseRemoteControlMessage({ ...hint, ...extra }));
  }
  assert.throws(() => parseRemoteControlMessage({ ...hint, version: 2 }));
  assert.throws(() => parseRemoteControlMessage({ ...hint, session_id: 'not-a-session' }));
  assert.throws(() => parseRemoteControlMessage({ ...hint, sequence: -1 }));
});

test('execution detail needs its own explicit controller opt-in, never the default Remote Web hello', () => {
  const identity = { deviceId: generateCanonicalId(), connectionId: generateCanonicalId(), hostGeneration: generateCanonicalId(), hostVersion: 'test-host' };
  const remoteWeb = createRemoteHello(identity.deviceId, 'remote-web');
  assert.equal(remoteWeb.capabilities.includes('wire.execution_detail_v1'), false, 'the default hello never asks for detail');
  assert.equal(acceptRemoteHello(remoteWeb, identity).negotiated_capabilities.includes('wire.execution_detail_v1'), false);
  assert.equal(createRemoteHello(identity.deviceId, 'gian-native', { executionHintsV1: true }).capabilities
    .includes('wire.execution_detail_v1'), false, 'hints alone do not opt in to detail');
  const controller = createRemoteHello(identity.deviceId, 'gian-native', { executionHintsV1: true, executionDetailV1: true });
  const reply = acceptRemoteHello(controller, identity);
  assert.ok(reply.negotiated_capabilities.includes('wire.execution_detail_v1'));
  assert.ok(reply.negotiated_capabilities.includes('wire.execution_hints_v1'));
  // A Host that predates the feature answers without it; the offer stays valid.
  const older = { ...reply, negotiated_capabilities: reply.negotiated_capabilities.filter(feature => feature !== 'wire.execution_detail_v1') };
  assert.deepEqual(validateRemoteHelloReply(older, controller, identity.connectionId, identity.hostGeneration), older);
  assert.throws(() => validateRemoteHelloReply(reply, remoteWeb, identity.connectionId, identity.hostGeneration), /offered protocol/);
});

test('interaction detail is negotiated only by controllers that opt in, and its fields parse', () => {
  const identity = { deviceId: generateCanonicalId(), connectionId: generateCanonicalId(), hostGeneration: generateCanonicalId(), hostVersion: 'test-host' };
  const remoteWeb = createRemoteHello(identity.deviceId, 'test-web');
  assert.equal(remoteWeb.capabilities.includes('wire.interaction_detail_v1'), false, 'the default hello never asks for interaction detail');
  const controller = createRemoteHello(identity.deviceId, 'gian-native', { interactionDetailV1: true });
  assert.ok(acceptRemoteHello(controller, identity).negotiated_capabilities.includes('wire.interaction_detail_v1'));

  const card = {
    id: generateCanonicalId(), revision: '1', session_id: generateCanonicalId(), turn_id: generateCanonicalId(),
    kind: 'native_choice', created_at: new Date(0).toISOString(),
    presentation: {
      title: 'Mock form interaction', description: 'd', risk: 'low',
      actions: [
        { id: generateCanonicalId(), label: 'Submit', tone: 'default', intent: 'approve' },
        { id: generateCanonicalId(), label: 'Cancel', tone: 'danger', values_optional: true, intent: 'reject' },
      ],
      inputs: [
        { id: generateCanonicalId(), label: 'Details', type: 'multiline_text', required: false, placeholder: 'Say more' },
        { id: generateCanonicalId(), label: 'Confirmed', type: 'boolean', required: true, description: 'Tick to confirm' },
      ],
    },
  };
  assert.equal(remoteInteractionSchema.safeParse(card).success, true);
  const resolution = { sequence: 1, resolution: { interaction_id: card.id, decision: 'allow_once', auto: false, turn: 1, ts: 1,
    answers: { confirmed: true, details: 'x', tags: ['a'] } } };
  assert.equal(executionHistoryEntrySchema.safeParse(resolution).success, true);
});

test('execution activity is negotiated only by controllers that opt in, and reasoning and sub-agent detail parse', () => {
  const identity = { deviceId: generateCanonicalId(), connectionId: generateCanonicalId(), hostGeneration: generateCanonicalId(), hostVersion: 'test-host' };
  const remoteWeb = createRemoteHello(identity.deviceId, 'remote-web');
  assert.equal(remoteWeb.capabilities.includes('wire.execution_activity_v1'), false, 'the default hello never asks for activity');
  assert.equal(acceptRemoteHello(remoteWeb, identity).negotiated_capabilities.includes('wire.execution_activity_v1'), false);
  assert.equal(createRemoteHello(identity.deviceId, 'gian-native', { executionHintsV1: true, executionDetailV1: true, interactionDetailV1: true })
    .capabilities.includes('wire.execution_activity_v1'), false, 'detail alone does not opt in to activity');
  const controller = createRemoteHello(identity.deviceId, 'gian-native', { executionDetailV1: true, executionActivityV1: true });
  const reply = acceptRemoteHello(controller, identity);
  assert.ok(reply.negotiated_capabilities.includes('wire.execution_activity_v1'));
  // A Host that predates the feature answers without it; the offer stays valid.
  const older = { ...reply, negotiated_capabilities: reply.negotiated_capabilities.filter(feature => feature !== 'wire.execution_activity_v1') };
  assert.deepEqual(validateRemoteHelloReply(older, controller, identity.connectionId, identity.hostGeneration), older);
  assert.throws(() => validateRemoteHelloReply(reply, remoteWeb, identity.connectionId, identity.hostGeneration), /offered protocol/);

  const base = { id: generateCanonicalId(), turn_id: generateCanonicalId(), turn: 1, ts: 1 };
  const agent = { ...base, kind: 'agent', status: 'done', agent_type: 'general-purpose', started_at: 1 };
  assert.equal(executionHistoryEntrySchema.safeParse({ sequence: 1, item: agent,
    detail: { description: 'Review the change', output: { text: 'Looks good.', delta: false, truncated: false } } }).success, true);
  assert.equal(executionHistoryEntrySchema.safeParse({ sequence: 1, item: agent, detail: { command: 'make' } }).success, false,
    'a sub-agent carries only its own detail');
  assert.equal(executionHistoryEntrySchema.safeParse({ sequence: 1, item: { ...base, kind: 'tool', name: 'Bash', status: 'success' },
    detail: { description: 'Review' } }).success, false, 'a description belongs to a sub-agent only');

  const reasoning = { after: 0, ...base, variant: 'full', text: 'Status first.', truncated: false };
  assert.equal(executionReasoningSchema.safeParse(reasoning).success, true);
  for (const bad of [{ ...reasoning, text: '' }, { ...reasoning, text: 'x'.repeat(EXECUTION_REASONING_TEXT_BYTES + 1) },
    { ...reasoning, sequence: 1 }, { ...reasoning, after: -1 }, { ...reasoning, variant: 'raw' }]) {
    assert.equal(executionReasoningSchema.safeParse(bad).success, false);
  }
  // Reasoning is optional beside a sync page: a page without it is what older controllers parse.
  assert.equal(executionSyncResultSchema.shape.reasoning.safeParse(undefined).success, true);
  assert.equal(executionSyncResultSchema.shape.reasoning.safeParse([reasoning]).success, true);
});
