import test from 'node:test';
import assert from 'node:assert/strict';
import { eventsText, hookStatusText } from './api_settings.js';

test('hookStatusText: never sent / ok / failed', () => {
  assert.equal(hookStatusText({ last_sent_at: null }), '아직 보낸 적 없음');
  assert.match(hookStatusText({ last_sent_at: '2026-11-05T06:00:00Z', last_event: 'ping', last_status: 200 }), /ping · 성공\(200\)$/);
  assert.match(hookStatusText({ last_sent_at: '2026-11-05T06:00:00Z', last_event: 'ping', last_status: null, last_error: 'timeout' }), /실패: timeout$/);
});

test('eventsText: Korean names, unknown passes through', () => {
  assert.equal(eventsText(['compute.finished', 'x']), '매일 계산 끝남, x');
});

test('b103 logResult: 2xx = 숫자, 그 밖 = 오류 글(없으면 상태·실패)', async () => {
  const { logResult } = await import('./api_settings.js');
  assert.deepEqual(logResult(200), { text: '200', ok: true });
  assert.deepEqual(logResult(500, 'HTTP 500'), { text: 'HTTP 500', ok: false });
  assert.deepEqual(logResult(401), { text: '401', ok: false });
  assert.deepEqual(logResult(null, 'timeout'), { text: 'timeout', ok: false });
  assert.deepEqual(logResult(null), { text: '실패', ok: false });
});
