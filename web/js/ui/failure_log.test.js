import test from 'node:test';
import assert from 'node:assert/strict';
import { riyadhTime, failureSources } from './failure_log.js';

test('b170_riyadh_time', () => {
  assert.equal(riyadhTime('2026-11-28T21:30:00Z'), '2026-11-29 00:30');
  assert.equal(riyadhTime('bad'), '');
});

test('b170_failure_sources_unique_sorted', () => {
  assert.deepEqual(failureSources([{ source: '계산' }, { source: 'iWizard' }, { source: '계산' }]), ['iWizard', '계산']);
});
