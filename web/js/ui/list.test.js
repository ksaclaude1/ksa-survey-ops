// statusEditBody(순수 함수)만 — 상태 고르기 DOM은 e2e(status_select_lowers_and_excludes_done)에서 본다.
import { test } from 'node:test';
import assert from 'node:assert/strict';

globalThis.document ??= { addEventListener() {} }; // list.js가 모듈 최상단에서 boundary:focus를 듣는다
const { statusEditBody, STATUS_CHOICES, assigneeNames, colWidths, windowMoves } = await import('./list.js');

const dash = { city_id: 7 };

test('status_choices_order', () => {
  assert.deepEqual(STATUS_CHOICES, ['진행예정', '진행중', '완료']);
});

test('status_edit_body_set_status', () => {
  assert.deepEqual(statusEditBody(dash, { bid: 'B1', status: '완료' }, '진행중'), { city_id: 7, bid: 'B1', status: '진행중' });
  assert.deepEqual(statusEditBody(dash, { bid: 'B1', status: '진행예정' }, '완료'), { city_id: 7, bid: 'B1', status: '완료' });
});

test('status_edit_body_same_or_unknown_is_null', () => {
  assert.equal(statusEditBody(dash, { bid: 'B1', status: '진행중' }, '진행중'), null);
  assert.equal(statusEditBody(dash, { bid: 'B1', status: '진행중' }, '끝'), null);
});

// 23차: 시트 도시의 이름표(활성 명단에 없는 배정 이름)도 선택지·필터에 나와야 '미배정'으로 안 보인다.
test('assignee_names_keep_sheet_only_names', () => {
  const d = { surveyors: ['가', '나'], boundaries: [{ assignee: 'USMAN' }, { assignee: '가' }, { assignee: null }, { assignee: 'ALI' }, { assignee: 'USMAN' }] };
  assert.deepEqual(assigneeNames(d), ['가', '나', 'ALI', 'USMAN']);
  assert.deepEqual(assigneeNames(d, [{ assignee: 'USMAN' }]), ['가', '나', 'USMAN']);
  assert.deepEqual(assigneeNames({ surveyors: ['가'] }), ['가']);
});

// 리뷰 M4: 시트 도시에서 활성 명단 밖 이름(시트 이름표 등)은 글자로 — 선택 상자로 실수로 덮어쓰지 않게.
test('assignee_locked_only_sheet_city_names_outside_roster', async () => {
  const { assigneeLocked } = await import('./list.js');
  const d = { sheet_only: true, surveyors: ['가'] };
  assert.equal(assigneeLocked(d, { assignee: 'LEE' }), true);
  assert.equal(assigneeLocked(d, { assignee: '가' }), false);
  assert.equal(assigneeLocked(d, { assignee: null }), false);
  assert.equal(assigneeLocked({ ...d, sheet_only: false }, { assignee: 'LEE' }), false); // 보통 도시는 그대로(비활성 진짜 조사자 등)
});

test('b36_col_widths_note_fixed_and_fit_1280', () => {
  for (const admin of [true, false]) {
    for (const editing of [false, true]) {
      const w = colWidths(editing, admin);
      assert.ok(w.every((x) => Number.isInteger(x) && x > 0), '모든 칸 고정 폭');
      assert.equal(w.length, editing ? 10 : 9, '53차: txt 칸 없음(ID를 누르면 받는다) · 62차: 맨 앞 고르기 칸');
      assert.equal(w[0], 40, '62차: 고르기 칸은 편집을 켜고 꺼도 같은 폭(흔들림 없음)');
      if (!editing) {
        assert.equal(w.reduce((a, x) => a + x, 0), admin ? 916 : 908, '62차: 합은 그대로');
        assert.ok(w.slice(0, 8).reduce((a, x) => a + x, 0) <= 732, '46차 I1: 1440 지도 옆에서 완료일까지 보임');
      }
      const note = w[w.length - 1];
      assert.ok(note >= 160 && note <= 200, `비고 ${note}`);
      assert.ok(w.reduce((a, x) => a + x, 0) <= 1232, '1280px 카드(1232) 안');
    }
  }
});

test('window_moves_back_to_top_and_end', () => {
  // 101차: 1,000행 표 — 위로 올라와 want 0인데 창이 10에서 멈추면 0..9행이 빈 행으로 남았다
  assert.equal(windowMoves(0, 10, 1000), true);
  assert.equal(windowMoves(940, 930, 1000), true); // 맨 끝(1000-60)
  assert.equal(windowMoves(100, 110, 1000), false); // 가운데 작은 움직임은 그대로
  assert.equal(windowMoves(0, 0, 1000), false);
  assert.equal(windowMoves(5, -1, 1000), true);
});
