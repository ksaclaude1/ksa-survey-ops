// 37차 역할 고르기(관리자 체크와 따로): 조사 안 함 / 조사자 / 현장 조사자 ↔ is_surveyor·is_field.
import { test } from 'node:test';
import assert from 'node:assert/strict';

globalThis.document ??= { addEventListener() {} };
const { ROLES, roleOf, roleFields, renameError, renameFailText, deleteSummary } = await import('./admin.js');

test('roles_select_maps_flags', () => {
  assert.deepEqual(ROLES.map(([, l]) => l), ['조사 안 함', '조사자', '현장 조사자']);
  assert.equal(roleOf({ is_surveyor: false, is_field: true }), 'none'); // 조사자가 아니면 현장 조사자도 아님
  assert.equal(roleOf({ is_surveyor: true, is_field: false }), 'surveyor');
  assert.equal(roleOf({ is_surveyor: true, is_field: true }), 'field');
  assert.deepEqual(roleFields('field'), { is_surveyor: true, is_field: true });
  assert.deepEqual(roleFields('surveyor'), { is_surveyor: true, is_field: false });
  assert.deepEqual(roleFields('none'), { is_surveyor: false, is_field: false });
});

// 74차 이름 바꾸기 대화상자 검사(서버 app_user_rename_check와 같은 규칙) · 실패 문구 · 삭제 확인 글.
test('rename_dialog_validation', () => {
  const users = [{ name: '김봉근' }, { name: 'Kim Il' }, { name: '다른이' }];
  assert.equal(renameError('김일', '김봉근', users), '');
  assert.equal(renameError('김봉근', '김봉근', users), '지금 이름과 같습니다');
  for (const dup of ['다른이', '다른 이', 'kimil', 'KIM  IL']) assert.equal(renameError(dup, '김봉근', users), '이미 있는 이름입니다', dup);
  for (const bad of ['', 'a/b', 'x'.repeat(21), '끝.', 'a*b']) assert.match(renameError(bad, '김봉근', users), /이름을 다시 확인/, bad);
  assert.equal(renameError('kim il', 'Kim Il', users), ''); // 자기 이름 대소문자만 바꾸기는 된다
});

test('rename_fail_text_and_delete_summary', () => {
  assert.match(renameFailText({ code: 'drive_rename_failed' }), /아무것도 바꾸지 않았습니다/);
  assert.match(renameFailText({ code: 'drive_rename_failed', detail: 'left_2' }), /2개가 새 이름으로 남았습니다/);
  assert.match(renameFailText({ code: 'rename_split', detail: 'left_3' }), /Drive 3개가/);
  assert.match(renameFailText({ code: 'conflict' }), /이미 있는 이름/);
  assert.match(renameFailText({ code: 'drive_conflict' }), /Drive에 새 이름/);
  assert.equal(deleteSummary({ planned: 2, doing: 1, done: 3 }),
    '배분된 진행예정 바운더리 2개는 미배정으로 돌아갑니다 · 진행중 1개·완료 3개는 기록으로 이름이 남습니다 · 일일 기록과 올린 조사 파일은 그대로 남습니다');
});
