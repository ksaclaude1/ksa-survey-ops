// 37차 영상 조사 현황 — 줄 만들기·권한·완료를 서로 묻기(A2-3, 두 방향 × 두 답 + 닫기)·한쪽 실패 알림. DOM 없이(ask·api를 바꿔 끼움).
import { test } from 'node:test';
import assert from 'node:assert/strict';

globalThis.document ??= { addEventListener() {} };
const { videoProgress, videoRows, canCompleteBoundary, canVideoSurveyor, boundaryCompletePlan, completeVideo, planBoundaryComplete, riyadhDay, removeVideo } =
  await import('./video.js');

const me = (name, extra = {}) => ({ city_id: 3, today: '2026-11-07', me: { name, is_admin: false, is_surveyor: true, ...extra } });
const F1 = { bid: 'F1', assignee: '말릭1', assignee_field: true, status: '진행중', field_done: true, field_done_at: '2026-11-06T21:30:00Z', video_done: false,
             video_note: '확인', video_note_by: '김봉근', video_note_at: '2026-11-07T06:00:00Z' };

test('video_rows_only_field_done', () => {
  const dash = { boundaries: [F1, { bid: 'A1', field_done: false }, { ...F1, bid: 'F2', video_done: true, video_done_at: '2026-11-05', video_note: null }] };
  const rows = videoRows(dash);
  assert.deepEqual(rows.map((r) => r.bid), ['F1', 'F2']);
  assert.deepEqual(rows[0], { bid: 'F1', assignee: '말릭1', field_day: '2026-11-07', status: '진행중', video_done: false, video_day: null,
                              note: '확인', note_meta: '김봉근 · 11/7' }); // 리야드 날짜(UTC 21:30 = 다음 날 00:30)
  assert.deepEqual([rows[1].video_done, rows[1].video_day, rows[1].note_meta], [true, '2026-11-05', null]);
  assert.equal(riyadhDay(null), null);
});

// 40차: '이름 · 날짜' 줄은 칸 밑에서 빠져 툴팁으로 — 넣은 사람이 없으면(옛 행) 날짜만.
test('b40_note_meta_goes_to_tooltip', async () => {
  const { noteTitle } = await import('./video.js');
  const [row] = videoRows({ boundaries: [F1] });
  assert.equal(noteTitle(row), '김봉근 · 11/7 입력');
  const [old] = videoRows({ boundaries: [{ ...F1, video_note_by: null }] });
  assert.equal(noteTitle(old), '11/7 입력');
});

test('permissions_video_done_equals_boundary_completion', () => {
  assert.equal(canCompleteBoundary(me('말릭1'), F1), true); // 담당자
  assert.equal(canCompleteBoundary(me('김봉근'), F1), false); // 다른 조사자 — 영상 조사 완료도 못 함(A3-1)
  assert.equal(canCompleteBoundary(me('관리', { is_admin: true, is_surveyor: false }), F1), true);
  assert.equal(canVideoSurveyor(me('김봉근')), false); // 39차 A3-1: 영상 조사자 칸은 관리자만
  assert.equal(canVideoSurveyor(me('x', { is_admin: true, is_surveyor: false })), true);
});

test('plans_ask_only_when_other_half_open', () => {
  assert.equal(boundaryCompletePlan(me('말릭1'), F1), 'ask');
  assert.equal(boundaryCompletePlan(me('말릭1'), { ...F1, video_done: true }), 'boundary');
  assert.equal(boundaryCompletePlan(me('말릭1'), { ...F1, field_done: false }), 'boundary');
});

function fakeApi(fail = {}) {
  const calls = [];
  const api = async (action, body) => {
    calls.push([action, body]);
    if (fail[action]) throw Object.assign(new Error(fail[action]), { code: fail[action] });
    return { bid: body.bid, action };
  };
  return { api, calls };
}

// 114차: 영상 조사 완료는 묻지 않고 영상 조사만 — 바운더리 완료(complete_on)는 부르지 않는다(바운더리가 완료든 아니든).
test('b114_video_complete_never_asks_never_completes_boundary', async () => {
  const dash = me('말릭1');
  for (const b of [F1, { ...F1, status: '완료' }]) {
    const { api, calls } = fakeApi();
    const msg = await completeVideo(dash, b, '2026-11-06', { api, ask: async () => assert.fail('묻지 않아야') });
    assert.equal(msg, null);
    assert.deepEqual(calls, [['set_video_done', { city_id: 3, bid: 'F1', done: true, day: '2026-11-06' }]]);
  }
  const r = fakeApi({ set_video_done: 'forbidden' });
  assert.match(await completeVideo(dash, F1, '2026-11-07', { api: r.api }), /^영상 조사 완료는 못 했습니다/);
});

test('boundary_complete_asks_video_both_one_cancel', async () => {
  const dash = me('말릭1');
  for (const [answer, go, videoCalls] of [['both', true, 1], ['one', true, 0], [null, false, 0]]) {
    const { api, calls } = fakeApi();
    const asked = [];
    const plan = await planBoundaryComplete(dash, F1, { api, ask: async (q, a, b) => (asked.push([q, a, b]), answer) });
    assert.deepEqual(asked, [['영상 조사도 완료 처리할까요?', '둘 다 완료', '바운더리만 완료']]);
    assert.equal(plan.go, go, String(answer));
    assert.equal(await plan.after(), null);
    assert.equal(calls.length, videoCalls);
  }
  // 영상 조사 쪽 실패 → 바운더리는 남고 알림
  const { api } = fakeApi({ set_video_done: 'forbidden' });
  const plan = await planBoundaryComplete(dash, F1, { api, ask: async () => 'both' });
  assert.match(await plan.after(), /^바운더리는 완료했습니다 · 영상 조사 완료는 못 했습니다/);
  // 목록 밖 → 묻지 않고 바로
  const p2 = await planBoundaryComplete(dash, { ...F1, field_done: false }, { ask: async () => assert.fail('묻지 않아야') });
  assert.equal(p2.go, true);
});

test('b38_video_rows_only_current_field_assignee', () => {
  // 현장 완료여도 지금 담당이 현장 조사자가 아니면(미배정·다른 사람으로 바뀜) 목록에서 뺀다 — 현장 조사자 칸 = 지금 담당자
  const dash = { boundaries: [
    { ...F1, field_done_by: '말릭2' },
    { ...F1, bid: 'F2', assignee: null, assignee_field: false },
    { ...F1, bid: 'F3', assignee: '김봉근', assignee_field: false },
  ] };
  const rows = videoRows(dash);
  assert.deepEqual(rows.map((r) => [r.bid, r.assignee]), [['F1', '말릭1']]);
});

test('b38_remove_video_asks_then_calls', async () => {
  const dash = me('말릭1');
  for (const [answer, want] of [['remove', ['video_remove']], [null, []]]) {
    const { api, calls } = fakeApi();
    const asked = [];
    const got = [];
    const msg = await removeVideo(dash, F1, { api, ask: async (q, t) => (asked.push([q, t]), answer), onRow: (row) => got.push(row) });
    assert.deepEqual(asked, [['영상 조사 현황에서 뺄까요?', '영상 조사자와 영상 조사 완료 기록도 지워집니다.']]);
    assert.deepEqual(calls, want.map((a) => [a, { city_id: 3, bid: 'F1' }]), String(answer));
    assert.equal(got.length, want.length);
    assert.equal(msg, null);
  }
  const { api } = fakeApi({ video_remove: 'forbidden' });
  assert.match(await removeVideo(dash, F1, { api, ask: async () => 'remove' }), /^빼기는 못 했습니다 — /);
});

test('b102_field_day_is_boundary_end_date', () => {
  // 바운더리 현황 완료일이 있으면 현장 완료일 = 그 날
  assert.equal(videoRows({ boundaries: [{ ...F1, end_date: '2026-11-03' }] })[0].field_day, '2026-11-03');
});

test('157차 videoProgress: 영상 조사 완료 수 / 줄 수(반올림 %), 줄이 없으면 0%', () => {
  assert.deepEqual(videoProgress([{ video_done: true }, { video_done: false }, { video_done: true }]), { done: 2, total: 3, pct: 67 });
  assert.deepEqual(videoProgress([]), { done: 0, total: 0, pct: 0 });
});
