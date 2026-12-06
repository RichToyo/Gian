import assert from 'node:assert/strict';
import { test } from 'node:test';
import { awaitsReply } from '../src/pa/engine.js';

test('a finished Worker that ends by asking something is awaiting a reply', () => {
  for (const asking of [
    'Build passed.\n\nShould I also update the docs?',
    'Fixed the bug. Do you want me to open a PR?**',
    'Let me know if you want me to proceed with the migration.',
    'Two approaches are possible (see above). Waiting for your confirmation before pushing.',
    'I need your decision on the API name.',
    'Ready to merge — shall I?',
    'Proceed with the release\uFF1F',
  ]) assert.equal(awaitsReply(asking), true, asking);
  for (const done of [
    '',
    'All 214 tests pass. The fix is in src/parser.ts:42.',
    'Why did it fail? The cache key ignored the locale. Fixed and verified with the new test.',
    'Ran the suite; 3 tests failed (listed above).',
  ]) assert.equal(awaitsReply(done), false, done);
});
