import test from 'node:test';
import assert from 'node:assert/strict';
import { canView } from './roles.js';
import { canBulk } from './bulktxt.js';

test('b171_can_view_admin_or_viewer', () => {
  assert.equal(canView({ is_admin: true }), true);
  assert.equal(canView({ is_viewer: true }), true);
  assert.equal(canView({ is_surveyor: true }), false);
  assert.equal(canView(null), false);
});

test('b172_viewer_plan_view_and_etc_reason_but_no_assign_or_remerge', async () => {
  const { assignBarParts } = await import('../ui/assign.js');
  const { etcState } = await import('../ui/dashboard.js');
  assert.deepEqual(assignBarParts({ is_viewer: true }, true, false), ['plan']);
  assert.deepEqual(assignBarParts({ is_admin: true }, true, false), ['assign']);
  assert.deepEqual(assignBarParts({ is_surveyor: true }, true, false), []);
  const st = etcState({ status: '실패', error: 'Drive 오류', requested_at: '2026-11-29T00:00:00Z' }, false, Date.now(), true);
  assert.match(st.text, /Drive 오류/);
  assert.equal(st.remerge, false);
});

test('b171_viewer_bulk_download_all', () => {
  assert.equal(canBulk({ is_viewer: true }, 'all'), true);
  assert.equal(canBulk({ is_viewer: true }, 'pending_all'), true);
  assert.equal(canBulk({ is_surveyor: true, name: 'a' }, 'all'), false);
});
