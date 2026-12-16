import test from 'node:test';
import assert from 'node:assert/strict';
import { renameResultLines, renameFailText } from './upload_rename.js';

test('renameResultLines: Drive 바꾼 수·이미 바뀜·다시 계산 결과', () => {
  const base = { day: '2026-11-15', name: '가', new_name: '나' };
  assert.deepEqual(renameResultLines({ ...base, drive_renamed: 3, compute: 'requested' }),
    ['2026-11-15 가 → 나', 'Drive 조사 폴더·파일 3개 이름을 바꿨습니다', '그날 다시 계산을 요청했습니다']);
  const r = renameResultLines({ ...base, drive_renamed: 0, compute: 'bad_request' });
  assert.match(r[1], /제출 기록만/);
  assert.match(r[2], /7일/);
  assert.match(renameResultLines({ ...base, drive_renamed: 1, compute: 'dispatch_failed' })[2], /다시 계산\]/);
});

test('renameFailText: 남은 개수·충돌·없음', () => {
  assert.match(renameFailText({ code: 'drive_rename_failed', detail: 'left_2' }), /2개/);
  assert.match(renameFailText({ code: 'drive_rename_failed' }), /아무것도/);
  assert.match(renameFailText({ code: 'rename_split', detail: 'left_1' }), /Drive에서/);
  assert.match(renameFailText({ code: 'rename_split', detail: 'unknown' }), /새로고침/);
  assert.match(renameFailText({ code: 'conflict' }), /이미 제출/);
  assert.match(renameFailText({ code: 'drive_conflict' }), /Drive/);
  assert.match(renameFailText({ code: 'not_found' }), /없거나/);
});
