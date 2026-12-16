import test from 'node:test';
import assert from 'node:assert/strict';
import { whoami } from '../actions/whoami.ts';

test('whoami wraps the authenticated name', () => {
  assert.deepEqual(whoami('배준호'), { name: '배준호' });
});
