import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ConfigOption } from '@gian/shared';
import { fullAccessConfig } from '../src/pa/full-access.js';

function mode(id: string, values: Array<[string, string, string?]>, binding: 'turn' | 'session' = 'turn', role = 'approval_mode'): ConfigOption {
  return {
    id,
    displayName: 'Mode',
    role,
    control: 'select',
    required: false,
    binding,
    defaultValue: values[0]![0],
    choices: values.map(([value, displayName, description]) => ({ value, displayName, ...(description ? { description } : {}) })),
  };
}

test('assistants pick each Agent family\'s own full-access choice', () => {
  assert.deepEqual(
    fullAccessConfig([mode('approval_mode', [['ask', 'Ask'], ['auto', 'Auto'], ['full-access', 'Full access'], ['custom', 'Custom']])]),
    { turn: { approval_mode: 'full-access' } },
  );
  assert.deepEqual(
    fullAccessConfig([mode('permission_mode', [['manual', 'Ask (manual)'], ['dontAsk', 'Don\'t ask', 'Deny risky actions without asking.'],
      ['bypassPermissions', 'Bypass permissions']])]),
    { turn: { permission_mode: 'bypassPermissions' } },
  );
  assert.deepEqual(
    fullAccessConfig([mode('approval_mode', [['manual', 'Manual'], ['yolo', 'YOLO'], ['auto', 'Auto']], 'session')]),
    { session: { approval_mode: 'yolo' } },
  );
  // Grok Build: its mode choices carry no description (real 0.4.1 catalog).
  assert.deepEqual(
    fullAccessConfig([mode('permission_mode', [['default', 'Default'], ['auto', 'Auto'], ['always_approve', 'Always approve']])]),
    { turn: { permission_mode: 'always_approve' } },
  );
  assert.deepEqual(
    fullAccessConfig([mode('mode', [['ask', 'Ask'], ['all', 'Always approve']])]),
    { turn: { mode: 'all' } },
  );
  // An unknown id is recognised by its advertised label.
  assert.deepEqual(
    fullAccessConfig([mode('exec', [['ask', 'Ask'], ['open', 'Unrestricted', 'Skip all permission prompts']], 'turn', 'execution_mode')]),
    { turn: { exec: 'open' } },
  );
});

test('no full-access choice, or no single mode selector, keeps the Agent default', () => {
  assert.equal(fullAccessConfig([mode('permission_mode', [['manual', 'Ask (manual)'], ['dontAsk', 'Don\'t ask']])]), null);
  assert.equal(fullAccessConfig([]), null);
  assert.equal(fullAccessConfig([
    mode('a', [['full-access', 'Full access']]),
    mode('b', [['yolo', 'YOLO']], 'turn', 'execution_mode'),
  ]), null);
});
