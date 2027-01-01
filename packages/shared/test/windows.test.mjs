import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readTerminals } from '../dist/index.js';

const shell = { id: 'tab-term-1', name: 'shell', session: 'alpha', drawing: { said: 90, sizes: [[80, 24, 0], [120, 40, 50]] }, profile: { cwd: '/repo', shell: '/bin/zsh' } };

test('a terminal comes through as it was told', () => {
  assert.deepEqual(readTerminals([shell]), [shell]);
});

test('what another version leaves out, or says in its own way, is left out', () => {
  assert.deepEqual(readTerminals([{ id: 'a', name: 'zsh' }]), [{ id: 'a', name: 'zsh', session: null, drawing: { said: 0, sizes: [] }, profile: {} }]);
  assert.deepEqual(readTerminals([{ ...shell, session: 7, profile: { cwd: 3, shell: '', more: 'x' }, drawing: { said: -1, sizes: [[80, 24, 0], [1, 24, 0], [80, 0, 0], [80, 24], [80, 24, 0.5], 'x', null, [1e9, 24, 0]] } }]),
    [{ ...shell, session: null, profile: {}, drawing: { said: 0, sizes: [[80, 24, 0]] } }]);
  for (const nothing of [undefined, null, 'x', {}, [null, 3, 'x', {}, { id: 'a' }, { id: '', name: 'x' }, { name: 'x' }]]) assert.deepEqual(readTerminals(nothing), []);
});
