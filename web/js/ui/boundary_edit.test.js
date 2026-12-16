// 28차 고르기 상태(순수 부분)만 — 체크박스·[선택 삭제] DOM은 e2e(b28_edit_select_delete)에서 본다.
import { test } from 'node:test';
import assert from 'node:assert/strict';

globalThis.document ??= { addEventListener() {} }; // list.js가 모듈 최상단에서 boundary:focus를 듣는다
const { toggleAll, pruneSelection, selectionOf, setEditing, resetEdit, isEditing, bulkDeleteKey } = await import('./boundary_edit.js');

test('bulk_delete_key_depends_on_sorted_bids', () => {
  assert.equal(bulkDeleteKey('alley', ['B', 'A']), bulkDeleteKey('alley', ['A', 'B']));
  assert.notEqual(bulkDeleteKey('alley', ['A', 'B']), bulkDeleteKey('alley', ['A', 'C']));
  assert.notEqual(bulkDeleteKey('alley', ['A']), bulkDeleteKey('main', ['A']));
  const bids = ['B', 'A'];
  bulkDeleteKey('alley', bids);
  assert.deepEqual(bids, ['B', 'A']); // 고른 순서는 안 바꾼다
});

test('toggle_all_selects_filtered_then_clears_only_them', () => {
  const sel = new Set(['X']); // 필터에 안 보이는 고른 행
  toggleAll(sel, ['A', 'B']);
  assert.deepEqual([...sel].sort(), ['A', 'B', 'X']);
  toggleAll(sel, ['A', 'B']); // 전부 골라져 있으면 그것만 푼다
  assert.deepEqual([...sel], ['X']);
  sel.add('A');
  toggleAll(sel, ['A', 'B']); // 일부만 → 전부 고르기
  assert.deepEqual([...sel].sort(), ['A', 'B', 'X']);
  toggleAll(sel, []); // 빈 필터는 아무것도 안 바꾼다
  assert.equal(sel.size, 3);
});

test('prune_drops_deleted_and_renamed_bids', () => {
  resetEdit();
  setEditing('alley', true);
  setEditing('main', true);
  selectionOf('alley').add('A').add('B').add('C');
  selectionOf('main').add('M-1');
  // B는 지워졌고 C는 C2로 이름이 바뀜
  pruneSelection([{ bid: 'A' }, { bid: 'C2' }, { bid: 'M-1', kind: 'main' }]);
  assert.deepEqual([...selectionOf('alley')], ['A']);
  assert.deepEqual([...selectionOf('main')], ['M-1']);
});

test('leaving_edit_clears_selection_of_that_kind_only', () => {
  resetEdit();
  setEditing('alley', true);
  setEditing('main', true);
  selectionOf('alley').add('A');
  selectionOf('main').add('M-1');
  setEditing('alley', false);
  assert.equal(isEditing('alley'), false);
  assert.equal(selectionOf('alley').size, 0);
  assert.deepEqual([...selectionOf('main')], ['M-1']);
  resetEdit(); // 도시 바꿈
  assert.equal(selectionOf('main').size, 0);
  assert.equal(isEditing('main'), false);
});
