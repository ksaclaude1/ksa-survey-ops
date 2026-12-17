// 169차 [조사 SHP 내려받기]: 목록(shp_list) → 미완료면 안 받음 → Drive에서 바로 받아 YYYYMMDD_SHP.zip 하나로.
import test from 'node:test';
import assert from 'node:assert/strict';
import { shpProblem, shpZipName, runShp, jobText, canCancel } from './download.js';

const dash = { today: '2026-11-28' };
const files = [
  { id: 'a', path: '20261127_SHP/현장조사/link.shp', size: 3, md5: 'x' },
  { id: 'b', path: '20261127_SHP/현장조사/link.dbf', size: 2, md5: 'y' },
];

test('b169_shp_problem', () => {
  assert.match(shpProblem({ files: [] }), /없습니다/);
  assert.match(shpProblem({ files, placeholders: 1, incomplete: [] }), /전송이 끝나지 않은/);
  assert.match(shpProblem({ files, placeholders: 0, incomplete: ['현장조사/link'] }), /현장조사\/link/);
  assert.equal(shpProblem({ files, placeholders: 0, incomplete: [] }), null);
  assert.equal(shpZipName('2026-11-27'), '20261127_survey_Data.zip');
});

test('b169_run_shp_zips_all_files_from_drive_with_token', async () => {
  const calls = [];
  const saved = [];
  const why = await runShp(dash, '2026-11-27', {
    call: async (action, body) => (calls.push([action, body]), { files, placeholders: 0, incomplete: [], skipped_names: [], access_token: 'T' }),
    fetch: async (url, opts) => {
      assert.equal(opts.headers.Authorization, 'Bearer T');
      const n = url.includes('/files/a?') ? 3 : 2;
      return { ok: true, arrayBuffer: async () => new Uint8Array(n).buffer };
    },
    save: async (_dir, name, data) => saved.push([name, data.length]),
    note: async () => {},
  });
  assert.equal(why, null);
  assert.deepEqual(calls, [['shp_list', { day: '20261127' }]]);
  assert.equal(saved[0][0], '20261127_survey_Data.zip');
});

test('12-17 run_shp: 서버 zip(YYYYMMDD_survey_Data.zip)은 다시 묶지 않고 그대로 저장', async () => {
  const saved = [];
  const why = await runShp(dash, '2026-11-27', {
    call: async () => ({ files: [{ id: 'z', path: '20261127_survey_Data.zip', size: 4, md5: 'm' }], placeholders: 0, incomplete: [], skipped_names: [], access_token: 'T' }),
    fetch: async () => ({ ok: true, arrayBuffer: async () => new Uint8Array([80, 75, 3, 4]).buffer }),
    save: async (_dir, name, data) => saved.push([name, [...data]]),
    note: async () => {},
  });
  assert.equal(why, null);
  assert.deepEqual(saved, [['20261127_survey_Data.zip', [80, 75, 3, 4]]]);
});

test('b169_iwizard_job_text', () => {
  const j = { id: 7, names: ['김봉근', '배준호'] };
  assert.equal(jobText({ ...j, status: 'pending' }), '#7 · 김봉근, 배준호 — 대기 중(회사 랩탑이 가져가기 전)');
  assert.match(jobText({ ...j, status: 'claimed', stage: 'uploading' }), /iWizard 업로드 중/);
  assert.match(jobText({ ...j, status: 'done' }), /조사 SHP 내려받기/);
  assert.match(jobText({ ...j, status: 'needs_review', error: '연락 끊김' }), /확인 필요: 연락 끊김.*다시 하지 않/);
  assert.match(jobText({ ...j, status: 'failed', error: null }), /실패/);
  assert.match(jobText({ id: 8, names: ['가'], videos: ['나'], status: 'pending' }), /^#8 · 가, 나\(영상\) — 대기/); // 177차
  assert.match(jobText({ id: 9, names: [], videos: ['나'], status: 'done' }), /^#9 · 나\(영상\) — 완료/);
  assert.match(jobText({ ...j, status: 'cancelled', error: '배준호 님이 취소' }), /취소됨 \(배준호 님이 취소\)/); // 180차
});

test('b180_iwizard_can_cancel_only_before_upload', () => {
  assert.equal(canCancel({ status: 'pending' }), true);
  assert.equal(canCancel({ status: 'claimed', stage: 'downloading' }), true);
  for (const stage of ['uploading', 'extracting', 'publishing']) assert.equal(canCancel({ status: 'claimed', stage }), false);
  for (const status of ['done', 'failed', 'needs_review', 'cancelled']) assert.equal(canCancel({ status }), false);
});

test('b169_run_shp_refuses_incomplete_and_reports', async () => {
  const notes = [];
  const why = await runShp(dash, '2026-11-27', {
    call: async () => ({ files, placeholders: 0, incomplete: ['현장조사/link'], skipped_names: [], access_token: 'T' }),
    fetch: async () => assert.fail('미완료면 받지 않는다'),
    save: async () => assert.fail('저장 안 함'),
    note: async (title, text, o) => notes.push([title, text, o]),
  });
  assert.match(why, /전송이 끝나지 않은/);
  assert.equal(notes[0][2].error, true);
});
