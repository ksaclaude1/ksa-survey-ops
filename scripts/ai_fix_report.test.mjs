// 12-19 ai_fix_report.mjs 시험: node --test scripts/ai_fix_report.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildReport, send } from './ai_fix_report.mjs';

const H = 'a'.repeat(40), B = 'b'.repeat(40);
const base = { FIX_ID: '7', STATUS: 'changed', PR: '12', BRANCH: 'ai-fix/7', HEAD_SHA: H, BASE_SHA: B, FILES: '["web/a.js"]', TESTS_PY: 'success', TESTS_WEB: 'failure', SUMMARY_FILE: 's' };
const rd = () => ' 고쳤습니다 \n';

test('changed: 모든 칸 + 시험 결과', () => {
  assert.deepEqual(buildReport(base, rd), { ksa_fix: { fix_id: 7, status: 'changed', summary: '고쳤습니다', pr: 12, branch: 'ai-fix/7', head_sha: H, base_sha: B, files: ['web/a.js'],
    tests: [{ name: 'python', ok: true }, { name: 'web-edge', ok: false }] } });
});
test('skipped 시험은 빼고, sha가 틀리면 error로 낮춘다', () => {
  assert.deepEqual(buildReport({ ...base, TESTS_PY: 'skipped', TESTS_WEB: 'skipped' }, rd).ksa_fix.tests, []);
  const r = buildReport({ ...base, HEAD_SHA: 'xyz' }, rd).ksa_fix;
  assert.equal(r.status, 'error'); assert.equal(r.pr, undefined);
});
test('STATUS 없음 = error + 기본 글, no_change = 요약 그대로', () => {
  const miss = () => { throw new Error('none'); };
  assert.equal(buildReport({ FIX_ID: '3', SUMMARY_FILE: 's' }, miss).ksa_fix.status, 'error');
  assert.match(buildReport({ FIX_ID: '3', SUMMARY_FILE: 's' }, miss).ksa_fix.summary, /멈춰/);
  assert.deepEqual(buildReport({ FIX_ID: '3', STATUS: 'no_change', SUMMARY_FILE: 's' }, rd).ksa_fix, { fix_id: 3, status: 'no_change', summary: '고쳤습니다' });
  assert.throws(() => buildReport({ FIX_ID: 'x' }, rd));
});

const env = { SUPABASE_URL: 'https://x.supabase.co/', KSA_FIX_SECRET: 'sek' };
const res = (status) => ({ status });
test('503은 다시 보내 성공, 헤더·주소·본문 확인', async () => {
  const calls = [];
  const f = async (u, o) => { calls.push([u, o]); return res(calls.length < 3 ? 503 : 200); };
  assert.equal(await send(env, { a: 1 }, f, async () => {}), 3);
  assert.equal(calls[0][0], 'https://x.supabase.co/functions/v1/telegram');
  assert.equal(calls[0][1].headers['X-Ksa-Fix-Secret'], 'sek');
  assert.equal(calls[0][1].body, '{"a":1}');
});
test('계속 503이면 3번 뒤 실패, 401은 바로 실패, 오류 글에 비밀값 없음', async () => {
  let n = 0;
  await assert.rejects(send(env, {}, async () => (n++, res(503)), async () => {}), (e) => !e.message.includes('sek') && /503/.test(e.message));
  assert.equal(n, 3);
  n = 0;
  await assert.rejects(send(env, {}, async () => (n++, res(401)), async () => {}), /401/);
  assert.equal(n, 1);
  n = 0;
  assert.equal(await send(env, {}, async () => { if (n++ < 1) throw new Error('net'); return res(200); }, async () => {}), 2);
});
