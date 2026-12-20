// Plan 4 T9: 일일 조사 완료 현황·마지막 계산 줄·[다시 계산] 날짜 막기의 순수 함수만 — DOM은 e2e.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { doneSummary, lastRunLine, recomputeBlock, computeErrorText, runStale, STALE_RUN_TEXT, inDashWindow, exportLine, uploadButtonLabel, surveyorTarget, etcState, etcChunks, fetchEtc, todayMissing, dayView, stopDay } from './dashboard.js';

const base = {
  daily_done: [
    { day: '2026-11-05', name: '김봉근', done_m: 1234, done_boundaries: 2 },
    { day: '2026-11-05', name: '배준호', done_m: 500, done_boundaries: 0 },
    { day: '2026-11-04', name: '김봉근', done_m: 9999, done_boundaries: 9 },
  ],
  daily: [{ day: '2026-11-05', name: '김봉근', km: 12.4 }, { day: '2026-11-05', name: '이광수', km: 3 }, { day: '2026-11-03', name: '배준호', km: 3 }],
  last_run: null,
  last_processed_day: null,
};
const ZERO = { done_boundaries: 0, done_m: 0, drive_m: 0 };

test('done_summary_rows_and_total', () => {
  const s = doneSummary(base, '2026-11-05');
  assert.equal(s.computed, true);
  assert.deepEqual(s.rows, [
    { name: '김봉근', done_boundaries: 2, done_m: 1234, drive_m: 12400, split: null }, // 37차 전 줄 = 구분 없음
    { name: '배준호', done_boundaries: 0, done_m: 500, drive_m: null, split: null },
    { name: '이광수', done_boundaries: 0, done_m: 0, drive_m: 3000, split: { main_m: 0, rk4_m: 0, alley_m: 0 } }, // 주행만 있는 이름(M6)
  ]);
  assert.deepEqual(s.total, { done_boundaries: 2, done_m: 1734, drive_m: 15400, split: null });
});

test('done_summary_split_rk4_main_alley: 37차 3구분 · 합계 · 문구', async () => {
  const { doneLineText } = await import('./dashboard.js');
  const dash = { ...base, daily: [{ day: '2026-11-07', name: '김봉근', km: 12.4 }], daily_done: [
    { day: '2026-11-07', name: '김봉근', done_m: 3500, done_boundaries: 1, main_m: 1000, rk4_m: 2000, alley_m: 500 },
    { day: '2026-11-07', name: '말릭1', done_m: 800, done_boundaries: 0, main_m: 0, rk4_m: 0, alley_m: 800 },
  ] };
  const s = doneSummary(dash, '2026-11-07');
  assert.deepEqual(s.rows[0].split, { main_m: 1000, rk4_m: 2000, alley_m: 500 });
  assert.deepEqual(s.total, { done_boundaries: 1, done_m: 4300, drive_m: 12400, split: { main_m: 1000, rk4_m: 2000, alley_m: 1300 } });
  assert.equal(doneLineText('김봉근', s.rows[0], '오늘 '),
    '김봉근 · 오늘 완료 바운더리 1개 · 메인도로 1.00 km · RK4 2.00 km · 골목길 0.50 km · 주행 12.40 km');
  // 옛 날(구분 없음): 합계만 + (구분 없음), 합계 줄도
  const old = doneSummary(base, '2026-11-05');
  assert.equal(doneLineText('김봉근', old.rows[0], ''), '김봉근 · 완료 바운더리 2개 · 조사 1.23 km (구분 없음) · 주행 12.40 km');
  assert.equal(doneLineText('도시 합계', old.total, ''), '도시 합계 · 완료 바운더리 2개 · 조사 1.73 km (구분 없음) · 주행 15.40 km');
});

test('done_summary_not_computed_vs_computed_empty', () => {
  // 줄도 없고 계산 표시도 없음 → 계산 전(주행만 있어도)
  assert.deepEqual(doneSummary(base, '2026-11-03'), { computed: false, rows: [], total: ZERO });
  // 마지막 run이 그날 성공 → 계산됨, 줄 0개(리뷰 I1)
  const okRun = { ...base, last_run: { day: '2026-11-02', status: 'ok', finished_at: 'x' } };
  assert.deepEqual(doneSummary(okRun, '2026-11-02'), { computed: true, rows: [], total: { ...ZERO, split: null } });
  assert.equal(doneSummary({ ...base, last_run: { day: '2026-11-02', status: 'failed', finished_at: 'x' } }, '2026-11-02').computed, false);
  // 매일 계산 run이 없던 도시(옛 기록뿐): last_processed_day 이하 → 계산됨
  assert.equal(doneSummary({ ...base, last_processed_day: '2026-11-02' }, '2026-11-01').computed, true);
  // run이 생긴 뒤에는 last_processed_day만으로는 계산됨이 아님 — 한 번도 계산 안 한 지난 날(최종 리뷰 M5)
  assert.equal(doneSummary({ ...okRun, last_processed_day: '2026-11-05' }, '2026-11-01').computed, false);
  assert.equal(doneSummary({ ...okRun, last_processed_day: '2026-11-05' }, '2026-11-04').computed, true); // daily_done 줄
  assert.equal(doneSummary({ ...base, last_processed_day: '2026-11-02' }, '2026-11-03').computed, false);
  assert.equal(doneSummary({ ...base, last_processed_day: '2026-11-03' }, '2026-11-03').rows.length, 1); // 배준호 주행만
});

test('last_run_line_states', () => {
  assert.equal(lastRunLine(null), null);
  assert.deepEqual(lastRunLine({ day: '2026-11-05', status: 'ok', finished_at: '2026-11-05T14:02:30+00:00', warnings: ['a', 'b'] }),
    { text: '마지막 계산(11/5분): 11/5 17:02 · 성공 · 경고 2개', failed: false, warnings: ['a', 'b'] });
  assert.deepEqual(lastRunLine({ day: '2026-11-04', status: 'ok', finished_at: '2026-11-05T14:02:30Z' }),
    { text: '마지막 계산(11/4분): 11/5 17:02 · 성공', failed: false, warnings: [] });
  assert.deepEqual(lastRunLine({ day: '2026-11-04', status: 'running', finished_at: null }),
    { text: '마지막 계산(11/4분): 계산 중…', failed: false, warnings: [] });
  assert.equal(lastRunLine({ day: '2026-11-04', status: 'queued', finished_at: null }).text, '마지막 계산(11/4분): 계산 중…');
  // 실패: 관리자는 이유(error)까지, 조사자(error 없음)는 '실패'만
  assert.deepEqual(lastRunLine({ day: '2026-11-05', status: 'failed', finished_at: '2026-11-05T14:02:00Z', error: '도시 A 실패', warnings: [] }),
    { text: '마지막 계산(11/5분): 11/5 17:02 · 실패 — 도시 A 실패', failed: true, warnings: [] });
  assert.equal(lastRunLine({ day: '2026-11-05', status: 'failed', finished_at: '2026-11-05T14:02:00Z', error: 'dispatch_failed' }).text,
    '마지막 계산(11/5분): 11/5 17:02 · 실패 — 계산 요청을 보내지 못했습니다');
  assert.equal(lastRunLine({ day: '2026-11-05', status: 'failed', finished_at: '2026-11-05T14:02:00Z' }).text, '마지막 계산(11/5분): 11/5 17:02 · 실패');
});

test('recompute_block_7_days_and_busy', () => {
  assert.equal(recomputeBlock('2026-11-05', '2026-11-05'), null);
  assert.equal(recomputeBlock('2026-10-30', '2026-11-05'), null); // 오늘−6
  assert.equal(recomputeBlock('2026-10-29', '2026-11-05'), 'rst는 7일만 보관해 다시 계산할 수 없습니다');
  assert.equal(recomputeBlock('2026-11-06', '2026-11-05'), '오늘보다 뒤 날짜는 계산할 수 없습니다');
  assert.equal(recomputeBlock('', '2026-11-05'), '날짜를 골라 주세요');
  // 리뷰 M3: 대기·진행 중이면 막는다, 끝났으면 안 막는다
  // 요청 뒤 30분까지만 막는다(멈춘 요청은 다시 누를 수 있게)
  const now = Date.parse('2026-11-05T14:00:00Z');
  const at = (min) => new Date(now - min * 60_000).toISOString();
  assert.equal(recomputeBlock('2026-11-05', '2026-11-05', { status: 'queued', finished_at: null, requested_at: at(1) }, now), '계산 중…');
  assert.equal(recomputeBlock('2026-11-05', '2026-11-05', { status: 'running', finished_at: null, requested_at: at(29) }, now), '계산 중…');
  assert.equal(recomputeBlock('2026-11-05', '2026-11-05', { status: 'queued', finished_at: null, requested_at: at(30) }, now), null);
  assert.equal(recomputeBlock('2026-11-05', '2026-11-05', { status: 'running', finished_at: null, requested_at: at(90) }, now), null);
  assert.equal(recomputeBlock('2026-11-05', '2026-11-05', { status: 'queued', finished_at: null }, now), null); // requested_at 없음 = 멈춤
  assert.equal(recomputeBlock('2026-11-05', '2026-11-05', { status: 'failed', finished_at: 'x' }), null);
});

test('run_stale_30_min', () => {
  const now = Date.parse('2026-11-05T14:00:00Z');
  const at = (min) => new Date(now - min * 60_000).toISOString();
  assert.equal(runStale(null, now), false);
  assert.equal(runStale({ status: 'ok', finished_at: 'x', requested_at: at(120) }, now), false); // 끝난 run은 멈춤 아님
  assert.equal(runStale({ status: 'queued', finished_at: null, requested_at: at(29) }, now), false);
  assert.equal(runStale({ status: 'queued', finished_at: null, requested_at: at(31) }, now), true);
  assert.equal(STALE_RUN_TEXT, '계산이 30분 넘게 시작되지 않았습니다 — 다시 요청할 수 있습니다');
});

test('compute_error_text', () => {
  assert.equal(computeErrorText({ code: 'github_not_configured' }), 'GitHub 연결 전이라 계산을 요청할 수 없습니다');
  assert.equal(computeErrorText({ code: 'bad_request' }, '2026-10-29', '2026-11-05'), 'rst는 7일만 보관해 다시 계산할 수 없습니다');
  // 7일 안(미래 날짜·리야드 날짜 넘김 등)은 rst 문구가 아님(최종 리뷰 M8)
  assert.equal(computeErrorText({ code: 'bad_request' }, '2026-11-05', '2026-11-05'), '이 날짜는 계산을 요청할 수 없습니다 — 새로고침 뒤 다시 시도해 주세요');
  assert.equal(computeErrorText({ code: 'bad_request' }), '이 날짜는 계산을 요청할 수 없습니다 — 새로고침 뒤 다시 시도해 주세요');
  assert.equal(computeErrorText({ code: 'offline' }), '인터넷 연결을 확인해 주세요');
});

// 6차 A: 14일 밖 지난 날은 서버(daily_done_for)의 computed를 그대로 쓴다.
test('done_summary_past_day_uses_server_computed', () => {
  const past = { ...base, daily_done: [{ day: '2026-09-01', name: '김봉근', done_m: 500, done_boundaries: 1 }], daily: [] };
  assert.equal(doneSummary(past, '2026-09-01', true).rows.length, 1);
  assert.deepEqual(doneSummary({ ...base, daily_done: [], daily: [] }, '2026-08-01', false), { computed: false, rows: [], total: ZERO });
  assert.equal(doneSummary({ ...base, daily_done: [], daily: [] }, '2026-08-01', true).computed, true); // 그날 run 성공, 완료 0
});

test('in_dash_window_14_days', () => {
  assert.equal(inDashWindow('2026-11-05', '2026-11-05'), true);
  assert.equal(inDashWindow('2026-10-23', '2026-11-05'), true); // 오늘−13
  assert.equal(inDashWindow('2026-10-22', '2026-11-05'), false);
  assert.equal(inDashWindow('2026-11-06', '2026-11-05'), false);
});

test('b173_parse_sheet_url', async () => {
  const { parseSheetUrl } = await import('./dashboard.js');
  const id = '1VcaRp3hvWEdsxDVd5ZChwlTFx5FSqjv1fVMPEQpjQxM';
  assert.deepEqual(parseSheetUrl(`https://docs.google.com/spreadsheets/d/${id}/edit?gid=1623733549#gid=1623733549`), { sheet_id: id, gid: 1623733549 });
  assert.deepEqual(parseSheetUrl(`https://docs.google.com/spreadsheets/d/${id}/edit`), { sheet_id: id });
  assert.equal(parseSheetUrl('https://example.com/x'), null);
  assert.equal(parseSheetUrl(''), null);
});

test('export_line_texts', async () => {
  const { uploadPreviewText } = await import('./dashboard.js');
  assert.deepEqual(exportLine({ tab: '리야드 V37 2차', cells: 12, url: 'https://x' }), { error: false, text: "시트 '리야드 V37 2차'에 12칸 덮어썼습니다", url: 'https://x' });
  assert.equal(uploadPreviewText({ tab: 'T', cells: 9, boundary_rows: 2, daily_cells: 3, new_rows: 1, new_cols: 1 }), "시트 'T': 바뀌는 칸 9개 (바운더리 2행 · 일일 3칸 · 새 행 1 · 새 이름 열 1)");
  assert.equal(uploadPreviewText({ tab: 'T', cells: 0 }), "시트 'T': 바뀌는 칸이 없습니다");
  assert.equal(exportLine(null, { code: 'sheet_tab_not_found' }).text, '시트에 그 탭이 없습니다 — 탭을 다시 골라 주세요');
  assert.equal(exportLine(null, { code: 'sheet_forbidden' }).text, '구글 시트 권한이 없습니다 — 시트를 회사 Gmail 계정과 공유했는지 확인');
  assert.equal(exportLine(null, { code: 'sheet_not_found' }).text, '시트를 찾지 못했습니다');
  assert.deepEqual(exportLine(null, { code: 'internal' }), { error: true, text: '시트에 쓰지 못했습니다 — 다시 시도해 주세요' });
});

// 리뷰 M4·I1: 날짜 입력은 완전한 날짜(서비스 시작일 ~ 오늘)만 받아 요청한다. Sheets API 꺼짐은 따로 알린다.
test('pickable_day_and_api_disabled_text', async () => {
  const { pickableDay, FIRST_DAY } = await import('./dashboard.js');
  assert.equal(FIRST_DAY, '2026-08-01');
  assert.equal(pickableDay('2026-09-01', '2026-11-05'), true);
  assert.equal(pickableDay('2026-08-01', '2026-11-05'), true);
  assert.equal(pickableDay('0202-09-01', '2026-11-05'), false); // 연도를 치는 중
  assert.equal(pickableDay('2026-07-31', '2026-11-05'), false);
  assert.equal(pickableDay('2026-11-06', '2026-11-05'), false);
  assert.equal(pickableDay('2026-09-31', '2026-11-05'), false);
  assert.equal(exportLine(null, { code: 'sheet_api_disabled' }).text, '구글 시트 API가 꺼져 있습니다');
});

// 15차: 마감 시각이 지났거나 조사기간이 끝나도(오늘 > period_to, 시작 전도) 조사자 버튼은 늘 있다.
test('upload_button_never_hidden_by_time', () => {
  const me = { name: '김봉근', is_surveyor: true, is_admin: false };
  for (const extra of [
    { deadline: '00:00' },
    { deadline: '23:59' },
    { period_from: '2026-10-01', period_to: '2026-10-31' }, // 끝남
    { period_from: '2026-12-01', period_to: '2026-12-31' }, // 시작 전
    { deadline: null, period_from: null, period_to: null },
  ]) {
    const dash = { today: '2026-11-05', me, submissions: [], ...extra };
    assert.equal(uploadButtonLabel(dash), '조사DB 올리기', JSON.stringify(extra));
    assert.equal(uploadButtonLabel({ ...dash, submissions: [{ name: '김봉근', state: '완료' }] }), '조사DB 수정', JSON.stringify(extra));
    assert.equal(uploadButtonLabel({ ...dash, submissions: [{ name: '김봉근', state: '없음' }] }), '조사DB 수정');
  }
  assert.equal(uploadButtonLabel({ today: '2026-11-05', me: { ...me, is_surveyor: false }, submissions: [] }), null);
});

// 26차: 관리자(조사자 아님)는 조사자를 골라 대신 — 안 고르면 ''(버튼은 보이되 [오늘 조사 없음]은 꺼짐), 그 밖은 null.
test('surveyor_target_admin_picker', () => {
  const base = { today: '2026-11-06', surveyors: ['가', '나'], submissions: [{ name: '나', state: '없음' }] };
  const admin = { ...base, me: { name: 'admin', is_admin: true, is_surveyor: false } };
  assert.equal(surveyorTarget(admin, ''), '');
  assert.equal(surveyorTarget(admin, '없는사람'), ''); // 명단 밖(도시 바꿈 등)은 안 고른 것으로
  assert.equal(surveyorTarget(admin, '가'), '가');
  assert.equal(uploadButtonLabel(admin, ''), '조사DB 올리기');
  assert.equal(uploadButtonLabel(admin, '가'), '조사DB 올리기');
  assert.equal(uploadButtonLabel(admin, '나'), '조사DB 수정');
  const surveyor = { ...base, me: { name: '나', is_admin: false, is_surveyor: true } };
  assert.equal(surveyorTarget(surveyor, '가'), '나'); // 조사자는 고른 값과 무관하게 본인
  assert.equal(uploadButtonLabel(surveyor), '조사DB 수정');
  const both = { ...base, me: { name: '가', is_admin: true, is_surveyor: true } };
  assert.equal(surveyorTarget(both, '나'), '가'); // 조사자이기도 한 관리자는 본인 버튼(고르기 없음)
  const neither = { ...base, me: { name: '손님', is_admin: false, is_surveyor: false } };
  assert.equal(surveyorTarget(neither, '가'), null);
  assert.equal(uploadButtonLabel(neither), null);
});

test('etc_state_button_and_status_texts', () => {
  const now = Date.parse('2026-11-05T12:00:00Z');
  const recent = '2026-11-05T11:30:00Z';
  const old = '2026-11-05T10:00:00Z';
  assert.equal(etcState(null, true, now), null); // 못 받음(옛 서버) → 버튼 없음
  assert.deepEqual(etcState({ status: '완료', files: 3 }, false, now), { enabled: true, text: '3명 병합', remerge: false }); // 리뷰 m4
  assert.deepEqual(etcState({ status: null }, false, now), { enabled: false, text: 'ETC 병합 대기 중', remerge: false });
  assert.deepEqual(etcState({ status: '대기', requested_at: recent }, true, now), { enabled: false, text: 'ETC 병합 대기 중', remerge: false });
  assert.deepEqual(etcState({ status: '병합 중', requested_at: recent }, false, now), { enabled: false, text: '병합 중', remerge: false });
  assert.equal(etcState({ status: '병합 중', requested_at: old, started_at: old }, true, now).remerge, true); // 1시간 넘게 그대로
  // 리뷰 m8: 오래 기다렸다 방금 시작한 실행은 멈춤이 아니다
  assert.equal(etcState({ status: '병합 중', requested_at: old, started_at: recent }, true, now).remerge, false);
  assert.deepEqual(etcState({ status: '실패', error: 'x' }, false, now), { enabled: false, text: '병합 실패 — 관리자에게 알려 주세요', remerge: false });
  assert.deepEqual(etcState({ status: '실패' }, true, now), { enabled: false, text: '병합 실패', remerge: true });
  assert.equal(etcState({ status: '실패', error: 'merge core 실패' }, true, now).text, '병합 실패 — merge core 실패'); // 리뷰 m7
  assert.equal(etcState({ status: '실패', error: 'e'.repeat(80) }, true, now).text, `병합 실패 — ${'e'.repeat(60)}…`);
  assert.deepEqual(etcState({ status: '없음' }, false, now), { enabled: false, text: '오늘 ETC 없음', remerge: false });
  assert.equal(etcState({ status: '완료' }, true, now).remerge, true);
  // 32차 리뷰 m7: 대기는 긴 범위의 이어 실행을 기다릴 수 있다 — 2시간은 멈춤 아님, 24시간 넘으면 멈춤
  assert.equal(etcState({ status: '대기', requested_at: old }, true, now).remerge, false);
  assert.equal(etcState({ status: '대기', requested_at: '2026-11-04T11:00:00Z' }, true, now).remerge, true);
});

test('etc_chunks_over_100mb', () => {
  assert.equal(etcChunks(100 * 1024 * 1024), null);
  assert.equal(etcChunks(undefined), null);
  assert.deepEqual(etcChunks(10, 5, 4), [{ offset: 0, length: 4 }, { offset: 4, length: 4 }, { offset: 8, length: 2 }]);
  const big = etcChunks(150 * 1024 * 1024);
  assert.equal(big.length, 5);
  assert.equal(big.reduce((n, c) => n + c.length, 0), 150 * 1024 * 1024);
});

test('fetch_etc_sends_size_per_chunk (재리뷰 n4)', async () => {
  const MB = 1024 * 1024;
  const seen = [];
  const get = async (action, body) => {
    seen.push(body);
    return new ArrayBuffer(body.length ?? 3);
  };
  assert.equal((await fetchEtc('2026-11-05', 3, get)).byteLength, 3);
  assert.deepEqual(seen, [{ day: '2026-11-05' }]); // 작으면 한 번에(조각 인자 없음)
  seen.length = 0;
  const blob = await fetchEtc('2026-11-05', 101 * MB, get);
  assert.equal(blob.size, 101 * MB);
  assert.equal(seen.length, 4);
  assert.ok(seen.every((b) => b.size === 101 * MB && b.day === '2026-11-05'));
  await assert.rejects(fetchEtc('2026-11-05', 101 * MB, async () => { throw Object.assign(new Error('changed'), { code: 'changed' }); }), { code: 'changed' });
});

test('lastRunLine: skipped(보관 창 밖) = 실패가 아니라 계산 안 함 + 이유', () => {
  const r = lastRunLine({ day: '2026-10-28', status: 'skipped', finished_at: '2026-11-05T10:00:00Z', error: 'rst 보관 기간', warnings: [] });
  assert.equal(r.failed, false);
  assert.match(r.text, /계산 안 함 — rst 보관 기간$/);
});

test('b61 dailyTotalM: 그날 조사자마다 메인도로 + RK4 + 골목길 합(옛 구분 없음 줄은 done_m)', async () => {
  const { dailyTotalM } = await import('./dashboard.js');
  assert.equal(dailyTotalM({ rows: [
    { done_m: 999, split: { main_m: 100, rk4_m: 20, alley_m: 30 } },
    { done_m: 50, split: null },
    { done_m: 0, split: { main_m: 0, rk4_m: 0, alley_m: 0 } },
  ] }), 200);
  assert.equal(dailyTotalM({ rows: [] }), 0);
});

test('b61 dailyCsv: 표 그대로 날짜(최근 먼저) × 조사자 km(소수 2자리, 쉼표 없음) + 합계, BOM·CRLF, 빈 칸 = 기록 없음', async () => {
  const { dailyCsv } = await import('./dashboard.js');
  const csv = dailyCsv({ surveyors: ['나', '가'], daily: [
    { day: '2026-11-09', name: '가', km: 1234.5 },
    { day: '2026-11-10', name: '가', km: 1.006 },
    { day: '2026-11-10', name: '다', km: 2 },
  ] });
  assert.equal(csv, '﻿날짜,가,나,다,합계\r\n2026-11-10,1.01,,2.00,3.01\r\n2026-11-09,1234.50,,,1234.50\r\n');
});

test('b132 dailyAverages: 조사자별 = 합 ÷ 0보다 큰 날, 전체 = 모두 합 ÷ 모두 날 수', async () => {
  const { dailyAverages } = await import('./dashboard.js');
  const a = dailyAverages({ surveyors: ['가', '나'], daily: [
    { day: '2026-11-09', name: '가', km: 100 },
    { day: '2026-11-10', name: '가', km: 50 },
    { day: '2026-11-11', name: '가', km: 0 },
    { day: '2026-11-10', name: '다', km: 30 },
  ], boundaries: [{ assignee: '다', assignee_field: true }, { assignee: '가', assignee_field: false }] });
  assert.deepEqual(a.rows.map((r) => [r.name, r.days, r.avg]), [['가', 2, 75], ['나', 0, null], ['다', 1, 30]]);
  assert.equal(a.days, 3);
  assert.equal(a.avg, 60);
  // 133차: 현장(다)·일반(가·나) 묶음 평균
  assert.deepEqual(a.field.rows.map((r) => r.name), ['다']);
  assert.equal(a.field.avg, 30);
  assert.deepEqual(a.normal.rows.map((r) => r.name), ['가', '나']);
  assert.equal(a.normal.avg, 75);
});

test('b61 csvFileName: {도시}_일일조사거리_{YYYYMMDD}.csv, 못 쓰는 글자는 _', async () => {
  const { csvFileName } = await import('../lib/plan.js');
  assert.equal(csvFileName('Jed/dah', '일일조사거리', '2026-11-10'), 'Jed_dah_일일조사거리_20261110.csv');
  assert.equal(csvFileName(null, '일일조사거리', '2026-11-10'), '도시_일일조사거리_20261110.csv');
});

test('b94_today_missing_skips_no_plan', () => {
  const dash = { surveyors: ['가', '나', '다', '라'], submissions: [{ name: '가', state: '완료' }, { name: '나', state: '없음' }], no_plan: ['다'] };
  assert.deepEqual(todayMissing(dash), ['라']); // 다 = 오늘 계획 없음 → 조사 없음처럼 안 셈
  assert.deepEqual(todayMissing({ ...dash, no_plan: undefined }), ['다', '라']); // 옛 서버(목록 없음)는 예전 그대로
});

test('155차 dayView: 지난 날 video_done(영상 완료 이름)은 그 날 응답 것, 없으면 []', () => {
  const dash = { today: '2026-11-27', surveyors: ['가'], submissions: [], video_done: ['가'] };
  assert.deepEqual(dayView(dash, { submissions: [], video_done: ['나'] }, '2026-11-26').video_done, ['나']);
  assert.deepEqual(dayView(dash, { submissions: [] }, '2026-11-26').video_done, []);
  assert.equal(dayView(dash, { submissions: [] }, '2026-11-27'), dash); // 오늘은 대시보드 그대로
});

test('156차 todayMissing: 영상조사DB를 올린 사람(video_done)은 안 낸 사람에서 빠진다', () => {
  const dash = { surveyors: ['가', '나', '다'], submissions: [{ name: '가', state: '완료' }], no_plan: [], video_done: ['나'] };
  assert.deepEqual(todayMissing(dash), ['다']);
  assert.deepEqual(todayMissing({ ...dash, video_done: undefined }), ['나', '다']); // 옛 응답(video_done 없음)
});

test('12-17 stopDay: 100.0%인 도시는 마지막 조사한 날에 멈춤, 아니면 오늘', () => {
  const d = (status) => ({ today: '2026-12-17', total_m: null, total_src: null, daily: [{ day: '2026-12-10', name: 'A', km: 1 }, { day: '2026-12-12', name: 'B', km: 1 }],
    boundaries: [{ bid: 'A1', kind: 'alley', length_m: 100, status, done_m: 0 }] });
  assert.equal(stopDay(d('완료')), '2026-12-12');
  assert.equal(stopDay(d('진행중')), '2026-12-17');
  assert.equal(stopDay({ ...d('완료'), daily: [] }), '2026-12-17');
  // 12-20 「100%라도 db 올라오면 새로운 날짜」: 서버 last_upload(영상만 올린 날도)·오늘 올라온 것
  assert.equal(stopDay({ ...d('완료'), last_upload: '2026-12-15' }), '2026-12-15');
  assert.equal(stopDay({ ...d('완료'), last_upload: '2026-12-11' }), '2026-12-12'); // daily가 더 늦으면 daily
  assert.equal(stopDay({ ...d('완료'), last_upload: null }), '2026-12-12'); // 옛 서버
  assert.equal(stopDay({ ...d('완료'), video_done: ['영상A'] }), '2026-12-17');
  assert.equal(stopDay({ ...d('완료'), submissions: [{ name: 'A', state: '완료' }] }), '2026-12-17');
  assert.equal(stopDay({ ...d('완료'), submissions: [{ name: 'A', state: '없음' }] }), '2026-12-12'); // 조사 없음은 DB 아님
});

test('12-17 dayView: 새 서버가 준 그 도시 사람(surveyors)을 그대로', () => {
  const dash = { today: '2026-12-17', surveyors: ['A', 'B'], submissions: [] };
  assert.deepEqual(dayView(dash, { submissions: [{ name: 'C' }], surveyors: ['C'] }, '2026-12-16').surveyors, ['C']);
  assert.deepEqual(dayView(dash, { submissions: [{ name: 'C' }] }, '2026-12-16').surveyors, ['A', 'B', 'C']); // 옛 서버
});